pub mod boards;
mod query;
pub mod secret;
pub mod sync;

use anyhow::{Context, Result};
use clip_crypto::Key;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use ulid::Ulid;
use zeroize::Zeroizing;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Text,
    Image,
    File,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub enum Content {
    Text(String),
    Image {
        width: usize,
        height: usize,
        rgba: Vec<u8>,
    },
    Files(Vec<(String, Vec<u8>)>),
}

impl Content {
    pub fn kind(&self) -> Kind {
        match self {
            Self::Text(_) => Kind::Text,
            Self::Image { .. } => Kind::Image,
            Self::Files(_) => Kind::File,
        }
    }

    pub fn is_secret(&self) -> bool {
        match self {
            Self::Text(text) => secret::is_secret(text),
            Self::Files(files) => files.iter().any(|(name, bytes)| {
                secret::is_secret(name) || std::str::from_utf8(bytes).is_ok_and(secret::is_secret)
            }),
            Self::Image { .. } => false,
        }
    }

    /// Identifies identical content. Kept in memory only.
    fn fingerprint(&self, is_secret: bool) -> [u8; 32] {
        fn field(digest: &mut Sha256, bytes: &[u8]) {
            digest.update(bytes.len().to_le_bytes());
            digest.update(bytes);
        }
        let mut digest = Sha256::new();
        digest.update([u8::from(is_secret), self.kind() as u8]);
        match self {
            Self::Text(text) => field(&mut digest, text.as_bytes()),
            Self::Image {
                width,
                height,
                rgba,
            } => {
                digest.update(width.to_le_bytes());
                digest.update(height.to_le_bytes());
                field(&mut digest, rgba);
            }
            Self::Files(files) => {
                for (name, bytes) in files {
                    field(&mut digest, name.as_bytes());
                    field(&mut digest, bytes);
                }
            }
        }
        digest.finalize().into()
    }

    /// Text that is one web address and nothing else.
    fn is_link(&self) -> bool {
        let Self::Text(text) = self else { return false };
        let text = text.trim();
        ["http://", "https://"].iter().any(|scheme| {
            text.get(..scheme.len())
                .is_some_and(|start| start.eq_ignore_ascii_case(scheme))
                && text.len() > scheme.len()
        }) && !text.contains(char::is_whitespace)
    }
}

fn ocr_context(id: &str) -> Vec<u8> {
    format!("ocr:{id}").into_bytes()
}

fn now() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Item {
    pub id: String,
    pub kind: Kind,
    pub source_app: Option<String>,
    pub created_at: u64,
    pub kept: bool,
    pub title: String,
    pub tags: Vec<String>,
    pub note: String,
    pub is_secret: bool,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Clip {
    pub item: Item,
    pub content: Content,
}

pub struct Store {
    db: Connection,
    index: Connection,
    key: Key,
    boards: Vec<boards::Board>,
}

impl Store {
    pub fn open(path: &Path, key: Key) -> Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS clips (id TEXT PRIMARY KEY, body BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS recent (id TEXT PRIMARY KEY, used INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS ocr (id TEXT PRIMARY KEY, body BLOB NOT NULL);",
        )?;
        db.execute_batch(sync::SCHEMA)?;
        db.execute_batch(boards::SCHEMA)?;
        let index = Connection::open_in_memory()?;
        index.execute_batch(
            "PRAGMA temp_store=MEMORY;
            CREATE VIRTUAL TABLE search USING fts5(id UNINDEXED, body);
            CREATE TABLE items (id TEXT PRIMARY KEY, created INTEGER, kept INTEGER, metadata TEXT,
                used INTEGER, hash BLOB, link INTEGER);
            CREATE INDEX items_hash ON items(hash);
            CREATE TABLE ocr (id TEXT PRIMARY KEY, text TEXT NOT NULL);",
        )?;
        let mut store = Self {
            db,
            index,
            key,
            boards: vec![],
        };
        store.load_boards()?;
        // Before the clips, because indexing a clip looks up its picture text.
        let mut query = store.db.prepare("SELECT id, body FROM ocr")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            // Text that can't be opened is only a cache, so it is read again.
            let opened =
                clip_crypto::open(&store.key, &ocr_context(&id), &row.get::<_, Vec<u8>>(1)?);
            if let Some(text) = opened.ok().and_then(|text| String::from_utf8(text).ok()) {
                store
                    .index
                    .execute("INSERT INTO ocr VALUES (?1,?2)", params![id, text])?;
            }
        }
        drop(rows);
        drop(query);
        let mut query = store.db.prepare("SELECT id, body FROM clips")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let bytes: Vec<u8> = row.get(1)?;
            let clip = store.decode(&id, &bytes)?;
            Self::index(&store.index, &clip)?;
        }
        drop(rows);
        drop(query);
        let mut query = store.db.prepare("SELECT id, used FROM recent")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            store.index.execute(
                "UPDATE items SET used=?2 WHERE id=?1",
                params![row.get::<_, String>(0)?, row.get::<_, i64>(1)?],
            )?;
        }
        drop(rows);
        drop(query);
        store.prune()?;
        Ok(store)
    }

    fn decode(&self, id: &str, bytes: &[u8]) -> Result<Clip> {
        let plaintext = Zeroizing::new(clip_crypto::open(&self.key, id.as_bytes(), bytes)?);
        Ok(bincode::deserialize(&plaintext)?)
    }

    fn index(index: &Connection, clip: &Clip) -> Result<()> {
        let item = &clip.item;
        index.execute("DELETE FROM search WHERE id=?1", [&item.id])?;
        if !item.is_secret {
            let body = match &clip.content {
                Content::Text(text) => text.clone(),
                Content::Files(files) => files
                    .iter()
                    .map(|(name, _)| name.as_str())
                    .collect::<Vec<_>>()
                    .join(" "),
                Content::Image { .. } => "image".into(),
            };
            let searchable = format!(
                "{} {} {} {} {} {}",
                item.title,
                item.tags.join(" "),
                item.note,
                item.source_app.as_deref().unwrap_or_default(),
                body,
                Self::picture_text(index, &item.id)?.unwrap_or_default()
            );
            index.execute(
                "INSERT INTO search VALUES (?1,?2)",
                params![item.id, searchable],
            )?;
        }
        index.execute(
            "INSERT OR REPLACE INTO items VALUES (?1,?2,?3,?4,
                COALESCE((SELECT used FROM items WHERE id=?1),?2),?5,?6)",
            params![
                item.id,
                item.created_at,
                item.kept,
                serde_json::to_string(item)?,
                clip.content.fingerprint(item.is_secret),
                !item.is_secret && clip.content.is_link()
            ],
        )?;
        Ok(())
    }

    fn picture_text(index: &Connection, id: &str) -> Result<Option<String>> {
        Ok(index
            .query_row("SELECT text FROM ocr WHERE id=?1", [id], |row| row.get(0))
            .optional()?)
    }

    /// The newest picture or file whose text hasn't been read yet.
    pub fn next_unread(&self) -> Result<Option<String>> {
        Ok(self
            .index
            .query_row(
                "SELECT id FROM items WHERE json_extract(metadata,'$.kind')<>'text'
                AND json_extract(metadata,'$.is_secret')=0 AND id NOT IN (SELECT id FROM ocr)
                ORDER BY used DESC, id DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// Text found in a clip's pictures. None means it hasn't been read yet.
    pub fn image_text(&self, id: &str) -> Result<Option<String>> {
        Self::picture_text(&self.index, id)
    }

    /// Remember the text found in a clip's pictures. It stays on this device, encrypted.
    /// Lines that look like secrets are dropped.
    pub fn set_image_text(&mut self, id: &str, text: &str) -> Result<()> {
        let clip = self.get(id)?;
        anyhow::ensure!(!clip.item.is_secret, "Secret clips are not searchable");
        let secret = |text: &str| Content::Text(text.into()).is_secret();
        let mut text = text
            .lines()
            .filter(|line| !secret(line))
            .collect::<Vec<_>>()
            .join("\n");
        if secret(&text) {
            text.clear();
        }
        let sealed = clip_crypto::seal(&self.key, &ocr_context(id), text.as_bytes())?;
        self.db.execute(
            "INSERT OR REPLACE INTO ocr VALUES (?1,?2)",
            params![id, sealed],
        )?;
        self.index.execute(
            "INSERT OR REPLACE INTO ocr VALUES (?1,?2)",
            params![id, text],
        )?;
        Self::index(&self.index, &clip)
    }

    fn save(&mut self, clip: &Clip, fields: sync::Fields) -> Result<()> {
        let id = &clip.item.id;
        let plaintext = Zeroizing::new(bincode::serialize(clip)?);
        let blob = clip_crypto::seal(&self.key, id.as_bytes(), &plaintext)?;
        let disk = self.db.transaction()?;
        let memory = self.index.transaction()?;
        disk.execute(
            "INSERT OR REPLACE INTO clips VALUES (?1,?2)",
            params![id, blob],
        )?;
        sync::record_save(&disk, &self.key, clip, fields)?;
        Self::index(&memory, clip)?;
        disk.commit()?;
        memory.commit()?;
        Ok(())
    }

    /// Record a clipboard copy. Copying something already in history moves that clip to the
    /// top, keeping its ID, tags and pin. The order is local to this device and never synced.
    pub fn capture(
        &mut self,
        content: Content,
        source_app: Option<String>,
        concealed: bool,
    ) -> Result<()> {
        let is_secret = concealed || content.is_secret();
        let existing: Option<String> = self
            .index
            .query_row(
                "SELECT id FROM items WHERE hash=?1 ORDER BY kept DESC, used DESC LIMIT 1",
                [content.fingerprint(is_secret)],
                |row| row.get(0),
            )
            .optional()?;
        let Some(id) = existing else {
            self.add(content, source_app, concealed)?;
            return Ok(());
        };
        let used = now()?;
        self.db.execute(
            "INSERT OR REPLACE INTO recent VALUES (?1,?2)",
            params![id, used],
        )?;
        self.index
            .execute("UPDATE items SET used=?2 WHERE id=?1", params![id, used])?;
        Ok(())
    }

    pub fn add(
        &mut self,
        content: Content,
        source_app: Option<String>,
        concealed: bool,
    ) -> Result<Item> {
        let is_secret = concealed || content.is_secret();
        let title = if is_secret {
            "Hidden secret".into()
        } else {
            match &content {
                Content::Text(text) => text
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(80)
                    .collect(),
                Content::Files(files) => files
                    .iter()
                    .map(|(name, _)| name.as_str())
                    .collect::<Vec<_>>()
                    .join(", "),
                Content::Image { width, height, .. } => format!("Image {width} × {height}"),
            }
        };
        let item = Item {
            id: Ulid::new().to_string(),
            kind: content.kind(),
            source_app,
            created_at: now()?,
            kept: false,
            title,
            tags: vec![],
            note: String::new(),
            is_secret,
        };
        self.save(
            &Clip {
                item: item.clone(),
                content,
            },
            sync::Fields::default(),
        )?;
        self.prune()?;
        Ok(item)
    }

    /// Matching clips, most recently copied first.
    pub fn list(&self, query: &str, limit: u32) -> Result<Vec<Item>> {
        self.select(query, limit, "1", "used DESC, id DESC")
    }

    /// Matching pinned clips, most recently copied first.
    pub fn list_pinned(&self, query: &str, limit: u32) -> Result<Vec<Item>> {
        self.select(query, limit, "kept=1", "used DESC, id DESC")
    }

    /// Every clip with the pinned ones first, so a limit never cuts them off.
    pub fn list_pinned_first(&self, limit: u32) -> Result<Vec<Item>> {
        self.select("", limit, "1", "kept DESC, used DESC, id DESC")
    }

    fn select(&self, query: &str, limit: u32, filter: &str, order: &str) -> Result<Vec<Item>> {
        let (matches, mut values) = query::Query::parse(query, chrono::Local::now()).sql();
        values.push(limit.into());
        let mut stmt = self.index.prepare(&format!(
            "SELECT metadata FROM items WHERE {filter} AND {matches} ORDER BY {order} LIMIT ?"
        ))?;
        let mut rows = stmt.query(rusqlite::params_from_iter(values))?;
        let mut items = Vec::new();
        while let Some(row) = rows.next()? {
            items.push(serde_json::from_str(&row.get::<_, String>(0)?)?);
        }
        Ok(items)
    }

    /// Every tag in use with its number of clips, most used first.
    pub fn tags(&self) -> Result<Vec<(String, u32)>> {
        let mut stmt = self.index.prepare(
            "SELECT t.value, count(*) FROM items, json_each(items.metadata,'$.tags') AS t
            GROUP BY t.value ORDER BY count(*) DESC, t.value LIMIT 200",
        )?;
        let tags = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(tags)
    }

    /// Replace a clip's note.
    pub fn set_note(&mut self, id: &str, note: String) -> Result<()> {
        let mut clip = self.get(id)?;
        clip.item.note = note;
        self.save(
            &clip,
            sync::Fields {
                note: true,
                ..Default::default()
            },
        )
    }

    pub fn get(&self, id: &str) -> Result<Clip> {
        let blob: Vec<u8> = self
            .db
            .query_row("SELECT body FROM clips WHERE id=?1", [id], |row| row.get(0))
            .context("Clip unavailable")?;
        self.decode(id, &blob)
    }

    pub fn set_kept(&mut self, id: &str, kept: bool) -> Result<()> {
        let mut clip = self.get(id)?;
        clip.item.kept = kept;
        self.save(
            &clip,
            sync::Fields {
                kept: true,
                ..Default::default()
            },
        )?;
        self.prune()
    }

    pub fn apply_ai(
        &mut self,
        id: &str,
        tags: Option<Vec<String>>,
        note: Option<String>,
    ) -> Result<()> {
        let mut clip = self.get(id)?;
        anyhow::ensure!(!clip.item.is_secret, "Secret clips are excluded from AI");
        let fields = sync::Fields {
            tags: tags.is_some(),
            note: note.is_some(),
            ..Default::default()
        };
        if let Some(tags) = tags {
            for tag in tags {
                if !clip.item.tags.contains(&tag) {
                    clip.item.tags.push(tag);
                }
            }
        }
        if let Some(note) = note {
            clip.item.note = note;
        }
        self.save(&clip, fields)
    }

    /// Replace a clip's tags (hotkey slots and categories live here as `slot:N` and `cat:id`).
    pub fn set_tags(&mut self, id: &str, tags: Vec<String>) -> Result<()> {
        let mut clip = self.get(id)?;
        let mut unique = Vec::new();
        for tag in tags {
            if !unique.contains(&tag) {
                unique.push(tag);
            }
        }
        clip.item.tags = unique;
        self.save(
            &clip,
            sync::Fields {
                tags: true,
                ..Default::default()
            },
        )
    }

    fn prune(&mut self) -> Result<()> {
        let mut stmt = self.index.prepare(
            "SELECT id FROM items WHERE kept=0 ORDER BY used DESC,id DESC LIMIT -1 OFFSET 2000",
        )?;
        let ids = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        for id in ids {
            if !self.on_a_board(&id) && !sync::tracked(&self.db, &id)? {
                self.delete(&id)?;
            }
        }
        Ok(())
    }

    fn unindex(index: &Connection, id: &str) -> Result<()> {
        index.execute("DELETE FROM search WHERE id=?1", [id])?;
        index.execute("DELETE FROM items WHERE id=?1", [id])?;
        index.execute("DELETE FROM ocr WHERE id=?1", [id])?;
        Ok(())
    }

    pub fn delete(&mut self, id: &str) -> Result<()> {
        let disk = self.db.transaction()?;
        let memory = self.index.transaction()?;
        disk.execute("DELETE FROM clips WHERE id=?1", [id])?;
        disk.execute("DELETE FROM recent WHERE id=?1", [id])?;
        disk.execute("DELETE FROM ocr WHERE id=?1", [id])?;
        sync::record_delete(&disk, &self.key, id)?;
        Self::unindex(&memory, id)?;
        disk.commit()?;
        memory.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_rebuilds_without_writing_plaintext_or_indexing_secrets() -> Result<()> {
        let path = std::env::temp_dir().join(format!("clipsync-{}.sqlite", Ulid::new()));
        let outcome = (|| {
            let key = clip_crypto::derive(b"regression test", &[0; 16])?;
            let mut store = Store::open(&path, key.clone())?;
            let public = store.add(
                Content::Text("Blueberry meeting minutes".into()),
                None,
                false,
            )?;
            let secret = store.add(Content::Text("password=watermelon".into()), None, false)?;
            assert!(secret.is_secret);
            assert_eq!(store.list("", 100)?.len(), 2);
            assert!(store.list("watermelon", 100)?.is_empty());
            store.set_kept(&public.id, true)?;
            drop(store);
            let file = std::fs::read(&path)?;
            for text in [b"Blueberry".as_slice(), b"watermelon".as_slice()] {
                assert!(!file.windows(text.len()).any(|bytes| bytes == text));
            }
            let mut store = Store::open(&path, key)?;
            let matches = store.list("blueb min", 100)?;
            assert_eq!(matches.len(), 1);
            assert!(matches[0].kept);
            store.delete(&public.id)?;
            assert!(store.list("blueb", 100)?.is_empty());
            Ok(())
        })();
        let _ = std::fs::remove_file(path);
        outcome
    }

    #[test]
    fn repeat_copies_move_up_and_pins_do_not_bury_new_clips() -> Result<()> {
        let path = std::env::temp_dir().join(format!("clipsync-{}.sqlite", Ulid::new()));
        let outcome = (|| {
            let key = clip_crypto::derive(b"regression test", &[0; 16])?;
            let mut store = Store::open(&path, key.clone())?;
            let text = |value: &str| Content::Text(value.into());
            let titles = |items: Vec<Item>| items.into_iter().map(|i| i.title).collect::<Vec<_>>();
            store.capture(text("first"), None, false)?;
            let first = store.list("", 1)?.remove(0);
            store.set_kept(&first.id, true)?;
            store.capture(text("second"), None, false)?;
            assert_eq!(titles(store.list("", 9)?), ["second", "first"]);
            assert_eq!(titles(store.list_pinned("", 9)?), ["first"]);
            assert_eq!(titles(store.list_pinned_first(1)?), ["first"]);
            std::thread::sleep(std::time::Duration::from_millis(5));
            store.capture(text("first"), None, false)?;
            assert_eq!(titles(store.list("", 9)?), ["first", "second"]);
            // Editing a clip must not lose its place, and neither must a restart.
            store.set_tags(&first.id, vec!["tag".into()])?;
            drop(store);
            let mut store = Store::open(&path, key)?;
            let items = store.list("", 9)?;
            assert_eq!(items[0].id, first.id);
            assert!(items[0].kept);
            assert_eq!(items[0].tags, ["tag"]);
            assert_eq!(items.len(), 2);
            // The same text marked as concealed must not reuse the visible clip.
            store.capture(text("first"), None, true)?;
            assert_eq!(store.list("", 9)?.len(), 3);
            Ok(())
        })();
        let _ = std::fs::remove_file(path);
        outcome
    }

    #[test]
    fn filters_narrow_the_history() -> Result<()> {
        let path = std::env::temp_dir().join(format!("clipsync-{}.sqlite", Ulid::new()));
        let outcome = (|| {
            let key = clip_crypto::derive(b"regression test", &[0; 16])?;
            let mut store = Store::open(&path, key)?;
            let recipe = store.add(
                Content::Text("Blueberry pie recipe".into()),
                Some("chrome.exe".into()),
                false,
            )?;
            store.add(Content::Text("https://example.com/pie".into()), None, false)?;
            store.add(
                Content::Files(vec![("pie.md".into(), vec![1])]),
                None,
                false,
            )?;
            store.add(Content::Text("password=pie12345".into()), None, false)?;
            store.set_tags(&recipe.id, vec!["Family Food".into(), "pie".into()])?;
            store.set_note(&recipe.id, "from grandma".into())?;
            store.set_kept(&recipe.id, true)?;
            let count = |query: &str| store.list(query, 100).map(|items| items.len());
            assert_eq!(count("pie")?, 3);
            for query in [
                "tag:family",
                "tag:\"family food\"",
                "app:chrome pie",
                "is:kept",
                "grandma",
                "kind:link",
                "KIND:Files pie",
                "today blueberry",
                "is:secret",
            ] {
                assert_eq!(count(query)?, 1, "{query}");
            }
            assert_eq!(count("yesterday")?, 0);
            assert_eq!(count("today")?, 4);
            assert_eq!(count("\"today\"")?, 0);
            assert_eq!(count("tag:")?, 4);
            assert_eq!(count("' OR 1=1 --")?, 0);
            assert_eq!(
                store.tags()?,
                [("Family Food".into(), 1), ("pie".into(), 1)]
            );
            Ok(())
        })();
        let _ = std::fs::remove_file(path);
        outcome
    }

    #[test]
    fn picture_text_is_searchable_encrypted_and_deleted_with_the_clip() -> Result<()> {
        let path = std::env::temp_dir().join(format!("clipsync-{}.sqlite", Ulid::new()));
        let outcome = (|| {
            let key = clip_crypto::derive(b"regression test", &[0; 16])?;
            let mut store = Store::open(&path, key.clone())?;
            let picture = store.add(
                Content::Image {
                    width: 1,
                    height: 1,
                    rgba: vec![0; 4],
                },
                None,
                false,
            )?;
            store.add(Content::Text("words".into()), None, false)?;
            assert_eq!(store.next_unread()?.as_deref(), Some(picture.id.as_str()));
            assert_eq!(store.image_text(&picture.id)?, None);
            store.set_image_text(&picture.id, "Zebra receipt\npassword: hunter2 xyz\nTotal")?;
            assert_eq!(store.next_unread()?, None);
            store.set_tags(&picture.id, vec!["bills".into()])?;
            drop(store);
            let file = std::fs::read(&path)?;
            assert!(!file.windows(5).any(|bytes| bytes == b"Zebra"));
            let mut store = Store::open(&path, key)?;
            assert_eq!(store.next_unread()?, None);
            assert_eq!(store.list("zebra tag:bills kind:image total", 9)?.len(), 1);
            assert!(store.list("hunter2", 9)?.is_empty());
            store.delete(&picture.id)?;
            assert_eq!(store.image_text(&picture.id)?, None);
            let left: u32 = store
                .db
                .query_row("SELECT count(*) FROM ocr", [], |row| row.get(0))?;
            assert_eq!(left, 0);
            Ok(())
        })();
        let _ = std::fs::remove_file(path);
        outcome
    }
}
