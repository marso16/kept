use std::collections::HashMap;

use proto::{Location, Message};

use super::{Db, User};

type LocationRow = (i64, i32, i32, Option<i32>, Option<i64>, i64);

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
            "SELECT message_id, lat_e6, lon_e6, accuracy_m,
                    (extract(epoch FROM live_until) * 1000)::BIGINT,
                    (extract(epoch FROM updated_at) * 1000)::BIGINT
             FROM message_locations WHERE message_id = ANY($1)",
        )
        .bind(&ids)
        .fetch_all(&self.pool)
        .await?;
        let mut by_message: HashMap<i64, Location> = rows
            .into_iter()
            .map(|(id, lat_e6, lon_e6, accuracy_m, live_until, updated_at)| {
                (
                    id,
                    Location {
                        lat_e6,
                        lon_e6,
                        accuracy_m,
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

    /// Stores a message carrying a place; `live_minutes` makes it live.
    pub async fn insert_location_message(
        &self,
        conversation_id: i64,
        sender: &User,
        place: (i32, i32, Option<i32>),
        live_minutes: Option<u32>,
    ) -> sqlx::Result<Option<Message>> {
        let (lat_e6, lon_e6, accuracy_m) = place;
        let mut tx = self.pool.begin().await?;
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO messages (conversation_id, sender_id, body, fade_at)
             SELECT $1, $2, '', now() + make_interval(secs => c.fade_after_secs::DOUBLE PRECISION)
             FROM conversations c WHERE c.id = $1
             RETURNING id",
        )
        .bind(conversation_id)
        .bind(sender.id)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO message_locations (message_id, lat_e6, lon_e6, accuracy_m, live_until)
             VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))",
        )
        .bind(id)
        .bind(lat_e6)
        .bind(lon_e6)
        .bind(accuracy_m)
        .bind(live_minutes.map(|m| m as i32))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        self.message(id).await
    }

    /// Moves a live location; false unless it is still live.
    pub async fn move_location(
        &self,
        message_id: i64,
        place: (i32, i32, Option<i32>),
    ) -> sqlx::Result<bool> {
        let (lat_e6, lon_e6, accuracy_m) = place;
        Ok(sqlx::query(
            "UPDATE message_locations
             SET lat_e6 = $2, lon_e6 = $3, accuracy_m = $4, updated_at = now()
             WHERE message_id = $1 AND live_until > now()",
        )
        .bind(message_id)
        .bind(lat_e6)
        .bind(lon_e6)
        .bind(accuracy_m)
        .execute(&self.pool)
        .await?
        .rows_affected()
            == 1)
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
            .insert_location_message(ab, &a, (33_888_000, 35_495_000, Some(20)), None)
            .await
            .unwrap()
            .unwrap();
        let place = once.location.unwrap();
        assert_eq!(
            (place.lat_e6, place.lon_e6, place.live_until),
            (33_888_000, 35_495_000, None)
        );
        // A place sent once does not move.
        assert!(!db.move_location(once.id, (1, 2, None)).await.unwrap());

        let live = db
            .insert_location_message(ab, &a, (33_888_000, 35_495_000, None), Some(15))
            .await
            .unwrap()
            .unwrap();
        assert!(live.location.as_ref().unwrap().live_until.is_some());
        assert!(
            db.move_location(live.id, (33_890_000, 35_500_000, Some(8)))
                .await
                .unwrap()
        );
        let moved = db
            .message(live.id)
            .await
            .unwrap()
            .unwrap()
            .location
            .unwrap();
        assert_eq!((moved.lat_e6, moved.accuracy_m), (33_890_000, Some(8)));
        assert!(db.stop_location(live.id).await.unwrap());
        assert!(!db.move_location(live.id, (1, 2, None)).await.unwrap());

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
