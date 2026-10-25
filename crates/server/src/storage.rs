//! Private object storage for attachments (Cloudflare R2 through its S3 API).

use anyhow::{Context, bail, ensure};
use s3::creds::Credentials;
use s3::{Bucket, Region};

pub struct Storage {
    bucket: Box<Bucket>,
}

/// Where an image's thumbnail is stored, next to the original.
pub fn thumb_key(key: &str) -> String {
    format!("{key}.thumb")
}

impl Storage {
    /// Reads R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY
    /// (plus R2_JURISDICTION=eu for EU buckets). None of them set means
    /// attachments are switched off; only some of them is a mistake.
    pub fn from_env() -> anyhow::Result<Option<Self>> {
        let var = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        let vars = [
            var("R2_ACCOUNT_ID"),
            var("R2_BUCKET"),
            var("R2_ACCESS_KEY_ID"),
            var("R2_SECRET_ACCESS_KEY"),
        ];
        let [Some(account_id), Some(bucket), Some(key), Some(secret)] = vars else {
            if vars.iter().all(Option::is_none) {
                return Ok(None);
            }
            bail!(
                "set all of R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, or none of them"
            );
        };
        let region = if var("R2_JURISDICTION").is_some_and(|j| j.eq_ignore_ascii_case("eu")) {
            Region::R2Eu { account_id }
        } else {
            Region::R2 { account_id }
        };
        let credentials = Credentials::new(Some(&key), Some(&secret), None, None, None)
            .context("R2 credentials")?;
        let bucket = Bucket::new(&bucket, region, credentials)
            .context("R2 bucket")?
            .with_path_style();
        Ok(Some(Self { bucket }))
    }

    pub async fn put(&self, key: &str, bytes: &[u8], content_type: &str) -> anyhow::Result<()> {
        let response = self
            .bucket
            .put_object_with_content_type(key, bytes, content_type)
            .await?;
        ensure!(
            response.status_code() == 200,
            "storage refused upload of {key}: HTTP {}",
            response.status_code()
        );
        Ok(())
    }

    pub async fn get(&self, key: &str) -> anyhow::Result<Vec<u8>> {
        let response = self.bucket.get_object(key).await?;
        ensure!(
            response.status_code() == 200,
            "storage could not return {key}: HTTP {}",
            response.status_code()
        );
        Ok(response.to_vec())
    }

    /// The object as a stream of chunks, so large files are never held in memory.
    pub async fn stream(&self, key: &str) -> anyhow::Result<s3::request::DataStream> {
        let response = self.bucket.get_object_stream(key).await?;
        ensure!(
            response.status_code == 200,
            "storage could not return {key}: HTTP {}",
            response.status_code
        );
        Ok(response.bytes)
    }

    /// Every object whose key starts with `prefix`, as (key, size in bytes).
    pub async fn list(&self, prefix: &str) -> anyhow::Result<Vec<(String, u64)>> {
        let pages = self.bucket.list(prefix.to_owned(), None).await?;
        Ok(pages
            .into_iter()
            .flat_map(|page| page.contents)
            .map(|object| (object.key, object.size))
            .collect())
    }

    /// Deleting something already gone is fine.
    pub async fn delete(&self, key: &str) -> anyhow::Result<()> {
        let response = self.bucket.delete_object(key).await?;
        let status = response.status_code();
        ensure!(
            matches!(status, 200 | 204 | 404),
            "storage could not delete {key}: HTTP {status}"
        );
        Ok(())
    }
}
