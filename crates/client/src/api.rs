use anyhow::bail;
use proto::{AuthResponse, Credentials, ErrorBody, Message};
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

    pub async fn history(&self, peer: &str, limit: u32) -> anyhow::Result<Vec<Message>> {
        self.get(&format!("/api/messages/{peer}?limit={limit}"))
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
