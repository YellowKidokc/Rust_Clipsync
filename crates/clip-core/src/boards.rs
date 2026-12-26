//! Boards hold lists, and lists hold clips in the order the user put them.
//! They live only on this device, sealed with the vault key.
use crate::{Item, Store};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use ulid::Ulid;

const CONTEXT: &[u8] = b"boards";
const MAX_BOARDS: usize = 100;
const MAX_LISTS: usize = 50;

pub(super) const SCHEMA: &str =
    "CREATE TABLE IF NOT EXISTS boards (id INTEGER PRIMARY KEY CHECK (id=1), body BLOB NOT NULL);";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Board {
    pub id: String,
    pub name: String,
    pub lists: Vec<List>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct List {
    pub id: String,
    pub name: String,
    pub clips: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Edit {
    AddBoard {
        name: String,
    },
    RenameBoard {
        board: String,
        name: String,
    },
    DeleteBoard {
        board: String,
    },
    AddList {
        board: String,
        name: String,
    },
    RenameList {
        list: String,
        name: String,
    },
    DeleteList {
        list: String,
    },
    /// Put clips in a list, ahead of `before` or at the end. They leave the list in `from`.
    Place {
        clips: Vec<String>,
        list: String,
        before: Option<String>,
        from: Option<String>,
    },
    TakeOff {
        clip: String,
        list: String,
    },
}

fn clean(name: &str) -> Result<String> {
    let name = name.trim();
    ensure!(
        !name.is_empty() && name.chars().count() <= 100,
        "Names must be 1-100 characters"
    );
    Ok(name.into())
}

fn new_list(name: String) -> List {
    List {
        id: Ulid::new().to_string(),
        name,
        clips: vec![],
    }
}

fn board<'a>(boards: &'a mut [Board], id: &str) -> Result<&'a mut Board> {
    boards
        .iter_mut()
        .find(|board| board.id == id)
        .context("That board no longer exists")
}

fn list<'a>(boards: &'a mut [Board], id: &str) -> Result<&'a mut List> {
    boards
        .iter_mut()
        .flat_map(|board| &mut board.lists)
        .find(|list| list.id == id)
        .context("That list no longer exists")
}

fn apply(boards: &mut Vec<Board>, edit: Edit) -> Result<()> {
    match edit {
        Edit::AddBoard { name } => {
            ensure!(boards.len() < MAX_BOARDS, "Too many boards");
            boards.push(Board {
                id: Ulid::new().to_string(),
                name: clean(&name)?,
                lists: vec![new_list("Clips".into())],
            });
        }
        Edit::RenameBoard { board: id, name } => board(boards, &id)?.name = clean(&name)?,
        Edit::DeleteBoard { board: id } => boards.retain(|board| board.id != id),
        Edit::AddList { board: id, name } => {
            let board = board(boards, &id)?;
            ensure!(board.lists.len() < MAX_LISTS, "Too many lists");
            board.lists.push(new_list(clean(&name)?));
        }
        Edit::RenameList { list: id, name } => list(boards, &id)?.name = clean(&name)?,
        Edit::DeleteList { list: id } => {
            for board in boards {
                board.lists.retain(|list| list.id != id);
            }
        }
        Edit::Place {
            clips,
            list: id,
            before,
            from,
        } => {
            // Dropping a clip on itself leaves everything where it is.
            if before.as_ref().is_some_and(|before| clips.contains(before)) {
                return Ok(());
            }
            list(boards, &id)?;
            if let Some(from) = from {
                list(boards, &from)?
                    .clips
                    .retain(|clip| !clips.contains(clip));
            }
            let target = &mut list(boards, &id)?.clips;
            target.retain(|clip| !clips.contains(clip));
            let position = before
                .and_then(|before| target.iter().position(|clip| *clip == before))
                .unwrap_or(target.len());
            target.splice(position..position, clips);
        }
        Edit::TakeOff { clip, list: id } => {
            list(boards, &id)?.clips.retain(|other| *other != clip);
        }
    }
    Ok(())
}

impl Store {
    pub(super) fn load_boards(&mut self) -> Result<()> {
        let sealed: Option<Vec<u8>> = self
            .db
            .query_row("SELECT body FROM boards", [], |row| row.get(0))
            .optional()?;
        if let Some(sealed) = sealed {
            let body =
                clip_crypto::open(&self.key, CONTEXT, &sealed).context("Could not open boards")?;
            self.boards = serde_json::from_slice(&body)?;
        }
        Ok(())
    }

    pub(super) fn on_a_board(&self, id: &str) -> bool {
        self.boards
            .iter()
            .flat_map(|board| &board.lists)
            .any(|list| list.clips.iter().any(|clip| clip == id))
    }

    fn item(&self, id: &str) -> Result<Option<Item>> {
        let metadata: Option<String> = self
            .index
            .query_row("SELECT metadata FROM items WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(metadata
            .map(|text| serde_json::from_str(&text))
            .transpose()?)
    }

    /// Every board. Clips that have been deleted are left out.
    pub fn boards(&self) -> Result<Vec<Board>> {
        let mut boards = self.boards.clone();
        for list in boards.iter_mut().flat_map(|board| &mut board.lists) {
            let mut found = Vec::with_capacity(list.clips.len());
            for id in std::mem::take(&mut list.clips) {
                if self.item(&id)?.is_some() {
                    found.push(id);
                }
            }
            list.clips = found;
        }
        Ok(boards)
    }

    /// The clips on one board, without repeats and in no particular order.
    pub fn board_items(&self, id: &str) -> Result<Vec<Item>> {
        let mut ids: Vec<&String> = self
            .boards
            .iter()
            .filter(|board| board.id == id)
            .flat_map(|board| &board.lists)
            .flat_map(|list| &list.clips)
            .collect();
        ids.sort();
        ids.dedup();
        let mut items = Vec::with_capacity(ids.len());
        for id in ids {
            items.extend(self.item(id)?);
        }
        Ok(items)
    }

    pub fn edit_boards(&mut self, edit: Edit) -> Result<()> {
        let mut added = Vec::new();
        if let Edit::Place { clips, .. } = &edit {
            ensure!((1..=500).contains(&clips.len()), "Choose some clips first");
            for id in clips {
                let item = self.item(id)?.context("That clip no longer exists")?;
                if !item.kept {
                    added.push(item.id);
                }
            }
        }
        let mut boards = self.boards()?;
        apply(&mut boards, edit)?;
        let sealed = clip_crypto::seal(&self.key, CONTEXT, &serde_json::to_vec(&boards)?)?;
        self.db.execute(
            "INSERT OR REPLACE INTO boards VALUES (1,?1)",
            params![sealed],
        )?;
        self.boards = boards;
        // A clip worth sorting is worth keeping, on every synced device.
        for id in added {
            self.set_kept(&id, true)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Content;

    #[test]
    fn boards_keep_their_order_and_their_clips() -> Result<()> {
        let path = std::env::temp_dir().join(format!("clipsync-{}.sqlite", Ulid::new()));
        let outcome = (|| {
            let key = clip_crypto::derive(b"regression test", &[0; 16])?;
            let mut store = Store::open(&path, key.clone())?;
            let mut ids = Vec::new();
            for text in ["a", "b", "c"] {
                ids.push(store.add(Content::Text(text.into()), None, false)?.id);
            }
            let name = |name: &str| name.to_owned();
            store.edit_boards(Edit::AddBoard {
                name: name(" Zebra recipes "),
            })?;
            let board = store.boards()?.remove(0);
            assert_eq!(board.name, "Zebra recipes");
            store.edit_boards(Edit::AddList {
                board: board.id.clone(),
                name: name("Tried"),
            })?;
            let lists = store.boards()?.remove(0).lists;
            let (first, second) = (lists[0].id.clone(), lists[1].id.clone());
            let place =
                |clips: &[&String], list: &str, before: Option<&String>, from: Option<&str>| {
                    Edit::Place {
                        clips: clips.iter().map(|id| id.to_string()).collect(),
                        list: list.into(),
                        before: before.cloned(),
                        from: from.map(String::from),
                    }
                };
            store.edit_boards(place(&[&ids[0], &ids[1]], &first, None, None))?;
            store.edit_boards(place(&[&ids[2]], &first, Some(&ids[1]), None))?;
            let clips = |store: &Store, list: usize| -> Result<Vec<String>> {
                Ok(store.boards()?.remove(0).lists.remove(list).clips)
            };
            assert_eq!(
                clips(&store, 0)?,
                [&ids[0], &ids[2], &ids[1]].map(Clone::clone)
            );
            // Reorder, drop on itself, then move to another list.
            store.edit_boards(place(&[&ids[1]], &first, Some(&ids[0]), Some(&first)))?;
            store.edit_boards(place(&[&ids[1]], &first, Some(&ids[1]), Some(&first)))?;
            assert_eq!(
                clips(&store, 0)?,
                [&ids[1], &ids[0], &ids[2]].map(Clone::clone)
            );
            store.edit_boards(place(&[&ids[0]], &second, None, Some(&first)))?;
            assert_eq!(clips(&store, 0)?, [&ids[1], &ids[2]].map(Clone::clone));
            assert_eq!(clips(&store, 1)?, [ids[0].clone()]);
            assert!(store.list("", 9)?.iter().all(|item| item.kept));
            // A failed move changes nothing.
            assert!(store
                .edit_boards(place(&[&ids[1]], "gone", None, Some(&first)))
                .is_err());
            assert!(store
                .edit_boards(place(&[&name("gone")], &first, None, None))
                .is_err());
            assert_eq!(clips(&store, 0)?.len(), 2);
            drop(store);

            let file = std::fs::read(&path)?;
            assert!(!file.windows(5).any(|bytes| bytes == b"Zebra"));
            let mut store = Store::open(&path, key)?;
            store.delete(&ids[1])?;
            assert_eq!(clips(&store, 0)?, [ids[2].clone()]);
            assert_eq!(store.board_items(&board.id)?.len(), 2);
            store.edit_boards(Edit::DeleteBoard { board: board.id })?;
            assert!(store.boards()?.is_empty());
            assert_eq!(store.list("", 9)?.len(), 2);
            Ok(())
        })();
        let _ = std::fs::remove_file(path);
        outcome
    }
}
