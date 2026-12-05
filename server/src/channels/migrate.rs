use rusqlite::{params, Connection, OptionalExtension};

use super::{now_ms, ChannelError};

const SQLITE: &[&str] = &[include_str!("../../migrations/sqlite/0001_init.sql")];

pub(crate) fn apply_sqlite(conn: &mut Connection) -> Result<(), ChannelError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at_ms INTEGER NOT NULL
        );",
    )?;

    let current: i64 = conn
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get::<_, Option<i64>>(0)
        })
        .optional()?
        .flatten()
        .unwrap_or(0);

    for (index, sql) in SQLITE.iter().enumerate() {
        let version = i64::try_from(index + 1).map_err(|_| ChannelError::Storage {
            message: "migration version overflow".to_owned(),
        })?;
        if version <= current {
            continue;
        }
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.execute(
            "INSERT INTO schema_migrations (version, applied_at_ms) VALUES (?1, ?2)",
            params![version, i64::try_from(now_ms()).unwrap_or(i64::MAX)],
        )?;
        tx.commit()?;
    }

    Ok(())
}
