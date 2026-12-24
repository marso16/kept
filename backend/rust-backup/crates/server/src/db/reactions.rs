use std::collections::HashMap;

use proto::{Message, Reaction};

use super::Db;

impl Db {
    /// Adds attachments and reactions to loaded messages.
    pub async fn decorate(&self, messages: &mut [Message]) -> sqlx::Result<()> {
        self.fill_attachments(messages).await?;
        self.fill_reactions(messages).await?;
        self.fill_polls(messages).await?;
        self.fill_locations(messages).await
    }

    async fn fill_reactions(&self, messages: &mut [Message]) -> sqlx::Result<()> {
        let ids: Vec<i64> = messages
            .iter()
            .filter(|m| !m.deleted)
            .map(|m| m.id)
            .collect();
        if ids.is_empty() {
            return Ok(());
        }
        let rows: Vec<(i64, String, String)> = sqlx::query_as(
            "SELECT r.message_id, r.emoji, u.username
             FROM message_reactions r JOIN users u ON u.id = r.user_id
             WHERE r.message_id = ANY($1)
             ORDER BY r.created_at, u.username",
        )
        .bind(&ids)
        .fetch_all(&self.pool)
        .await?;
        let mut by_message: HashMap<i64, Vec<Reaction>> = HashMap::new();
        for (message_id, emoji, username) in rows {
            let reactions = by_message.entry(message_id).or_default();
            match reactions.iter_mut().find(|r| r.emoji == emoji) {
                Some(r) => r.users.push(username),
                None => reactions.push(Reaction {
                    emoji,
                    users: vec![username],
                }),
            }
        }
        for m in messages {
            m.reactions = by_message.remove(&m.id).unwrap_or_default();
        }
        Ok(())
    }

    pub async fn reaction_of(&self, message_id: i64, user_id: i64) -> sqlx::Result<Option<String>> {
        sqlx::query_scalar(
            "SELECT emoji FROM message_reactions WHERE message_id = $1 AND user_id = $2",
        )
        .bind(message_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
    }

    /// Sets (or replaces) the user's one reaction on a message.
    pub async fn set_reaction(
        &self,
        message_id: i64,
        user_id: i64,
        emoji: &str,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, $3)
             ON CONFLICT (message_id, user_id) DO UPDATE SET emoji = EXCLUDED.emoji, created_at = now()",
        )
        .bind(message_id)
        .bind(user_id)
        .bind(emoji)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn remove_reaction(&self, message_id: i64, user_id: i64) -> sqlx::Result<()> {
        sqlx::query("DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2")
            .bind(message_id)
            .bind(user_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}
