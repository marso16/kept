use anyhow::bail;
use proto::{Attachment, AuthResponse, Credentials, ErrorBody, Message};
use serde::Serialize;
use serde::de::DeserializeOwned;

pub struct Api {
    pub http: reqwest::Client,
    pub base: String,
    pub token: String,
    pub username: String,
}

async fn parse<T: DeserializeOwned>(resp: reqwest::Response) -> anyhow::Result<T> {
    if resp.status().is_success() {
        return Ok(resp.json().await?);
    }
    let status = resp.status();
    match resp.json::<ErrorBody>().await {
        Ok(body) => bail!("{}", body.error),
        Err(_) => bail!("server returned {status}"),
    }
}

impl Api {
    pub async fn sign_in(base: &str, creds: &Credentials, register: bool) -> anyhow::Result<Self> {
        let http = reqwest::Client::new();
        let endpoint = if register { "register" } else { "login" };
        let resp = http
            .post(format!("{base}/api/{endpoint}"))
            .json(creds)
            .send()
            .await?;
        let auth: AuthResponse = parse(resp).await?;
        Ok(Self {
            http,
            base: base.to_owned(),
            token: auth.token,
            username: auth.username,
        })
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> anyhow::Result<T> {
        parse(
            self.http
                .get(format!("{}{path}", self.base))
                .bearer_auth(&self.token)
                .send()
                .await?,
        )
        .await
    }

    /// Uploads a file to a conversation (not yet sent in a message).
    pub async fn upload(
        &self,
        conversation_id: i64,
        name: &str,
        bytes: Vec<u8>,
    ) -> anyhow::Result<Attachment> {
        let resp = self
            .http
            .post(format!(
                "{}/api/conversations/{conversation_id}/attachments",
                self.base
            ))
            .query(&[("name", name)])
            .header("content-type", "application/octet-stream")
            .bearer_auth(&self.token)
            .body(bytes)
            .send()
            .await?;
        parse(resp).await
    }

    pub async fn post<B: Serialize, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> anyhow::Result<T> {
        self.send_json(reqwest::Method::POST, path, body).await
    }

    pub async fn put<B: Serialize, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> anyhow::Result<T> {
        self.send_json(reqwest::Method::PUT, path, body).await
    }

    async fn send_json<B: Serialize, T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: &B,
    ) -> anyhow::Result<T> {
        let resp = self
            .http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(&self.token)
            .json(body)
            .send()
            .await?;
        parse(resp).await
    }

    /// For endpoints that answer 204 No Content.
    pub async fn send_empty(&self, method: reqwest::Method, path: &str) -> anyhow::Result<()> {
        let resp = self
            .http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(&self.token)
            .send()
            .await?;
        if resp.status().is_success() {
            return Ok(());
        }
        parse::<serde_json::Value>(resp).await.map(|_| ())
    }

    pub async fn history(&self, conversation_id: i64, limit: u32) -> anyhow::Result<Vec<Message>> {
        self.get(&format!(
            "/api/conversations/{conversation_id}/messages?limit={limit}"
        ))
        .await
    }

    pub async fn logout(&self) {
        let _ = self
            .http
            .post(format!("{}/api/logout", self.base))
            .bearer_auth(&self.token)
            .send()
            .await;
    }

    pub fn ws_url(&self) -> String {
        format!("{}/ws", self.base.replacen("http", "ws", 1))
    }
}
