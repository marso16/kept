use std::collections::HashMap;

use proto::{Location, Message};

use super::{Db, User};

type LocationRow = (i64, Option<i64>, i64);

impl Db {
    pub(super) async fn fill_locations(&self, messages: &mut [Message]) -> sqlx::Result<()> {
        let ids: Vec<i64> = messages
            .iter()
            .filter(|m| !m.deleted)
            .map(|m| m.id)
            .collect();
        if ids.is_empty() {
            return Ok(());
        }
        let rows: Vec<LocationRow> = sqlx::query_as(
            "SELECT message_id,
                    (extract(epoch FROM live_until) * 1000)::BIGINT,
                    (extract(epoch FROM updated_at) * 1000)::BIGINT
             FROM message_locations WHERE message_id = ANY($1)",
        )
        .bind(&ids)
        .fetch_all(&self.pool)
        .await?;
        let mut by_message: HashMap<i64, Location> = rows
            .into_iter()
            .map(|(id, live_until, updated_at)| {
                (
                    id,
                    Location {
                        live_until,
                        updated_at,
                    },
                )
            })
            .collect();
        for m in messages {
            m.location = by_message.remove(&m.id);
        }
        Ok(())
    }

    /// Stores a message carrying a place (sealed in `body`); `live_minutes`
    /// makes it live.
    pub async fn insert_location_message(
        &self,
        conversation_id: i64,
        sender: &User,
        body: &str,
        live_minutes: Option<u32>,
    ) -> sqlx::Result<Option<Message>> {
        let mut tx = self.pool.begin().await?;
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO messages (conversation_id, sender_id, body, fade_at)
             SELECT $1, $2, $3, now() + make_interval(secs => c.fade_after_secs::DOUBLE PRECISION)
             FROM conversations c WHERE c.id = $1
             RETURNING id",
        )
        .bind(conversation_id)
        .bind(sender.id)
        .bind(body)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO message_locations (message_id, live_until)
             VALUES ($1, now() + make_interval(mins => $2))",
        )
        .bind(id)
        .bind(live_minutes.map(|m| m as i32))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        self.message(id).await
    }

    /// Moves a live location (a new sealed body); false unless it is still live.
    pub async fn move_location(&self, message_id: i64, body: &str) -> sqlx::Result<bool> {
        let mut tx = self.pool.begin().await?;
        let live = sqlx::query(
            "UPDATE message_locations SET updated_at = now()
             WHERE message_id = $1 AND live_until > now()",
        )
        .bind(message_id)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;
        if live {
            sqlx::query("UPDATE messages SET body = $2 WHERE id = $1")
                .bind(message_id)
                .bind(body)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(live)
    }

    /// Ends live sharing now; false if it was not live.
    pub async fn stop_location(&self, message_id: i64) -> sqlx::Result<bool> {
        Ok(sqlx::query(
            "UPDATE message_locations SET live_until = now()
             WHERE message_id = $1 AND live_until > now()",
        )
        .bind(message_id)
        .execute(&self.pool)
        .await?
        .rows_affected()
            == 1)
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user as user;
    use super::*;

    #[sqlx::test]
    async fn live_locations_move_until_stopped(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        let ab = db.direct_conversation(a.id, b.id).await.unwrap();
        let once = db
            .insert_location_message(ab, &a, "kx1:here", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(once.body, "kx1:here");
        assert_eq!(once.location.unwrap().live_until, None);
        // A place sent once does not move.
        assert!(!db.move_location(once.id, "kx1:there").await.unwrap());

        let live = db
            .insert_location_message(ab, &a, "kx1:here", Some(15))
            .await
            .unwrap()
            .unwrap();
        assert!(live.location.as_ref().unwrap().live_until.is_some());
        assert!(db.move_location(live.id, "kx1:there").await.unwrap());
        assert_eq!(
            db.message(live.id).await.unwrap().unwrap().body,
            "kx1:there"
        );
        assert!(db.stop_location(live.id).await.unwrap());
        assert!(!db.move_location(live.id, "kx1:elsewhere").await.unwrap());

        // Deleting the message takes the place with it.
        db.delete_message(live.id).await.unwrap();
        assert!(
            db.message(live.id)
                .await
                .unwrap()
                .unwrap()
                .location
                .is_none()
        );
    }
}
