//! Smaller videos: "Standard" and "HD" uploads are re-encoded with ffmpeg
//! (H.264 and AAC in MP4, which every phone plays). "Original" is kept as sent.

use std::sync::LazyLock;
use std::time::Duration;

use tokio::process::Command;
use tokio::sync::Semaphore;

/// How a video should be sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quality {
    /// Longest side at most 1280 (720p), smaller file.
    Standard,
    /// Longest side at most 1920 (1080p).
    Hd,
}

impl Quality {
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "standard" => Some(Self::Standard),
            "hd" => Some(Self::Hd),
            _ => None,
        }
    }

    fn settings(self) -> (u32, &'static str, &'static str) {
        match self {
            Self::Standard => (1280, "28", "96k"),
            Self::Hd => (1920, "23", "128k"),
        }
    }
}

/// One video at a time: the machine has two cores and other work to do.
static ENCODES: LazyLock<Semaphore> = LazyLock::new(|| Semaphore::new(1));
/// Give up on a stuck encode; the original is sent instead.
const LIMIT: Duration = Duration::from_secs(300);

/// The re-encoded video, or None to send the original (ffmpeg missing or
/// failed, or the result is not smaller).
pub async fn compress(bytes: &[u8], quality: Quality) -> Option<Vec<u8>> {
    let _turn = ENCODES.acquire().await.ok()?;
    let dir = std::env::temp_dir().join(format!("kept-video-{}", crate::auth::new_token()));
    tokio::fs::create_dir_all(&dir).await.ok()?;
    let result = encode(&dir, bytes, quality).await;
    let _ = tokio::fs::remove_dir_all(&dir).await;
    result.filter(|out| out.len() < bytes.len())
}

async fn encode(dir: &std::path::Path, bytes: &[u8], quality: Quality) -> Option<Vec<u8>> {
    let input = dir.join("in");
    let output = dir.join("out.mp4");
    tokio::fs::write(&input, bytes).await.ok()?;
    let (side, crf, audio) = quality.settings();
    // Fit the longest side, never enlarge, keep even dimensions.
    let scale =
        format!("scale=w='if(gte(iw,ih),min(iw,{side}),-2)':h='if(gte(iw,ih),-2,min(ih,{side}))'");
    let run = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i"])
        .arg(&input)
        .args([
            "-vf", &scale, "-c:v", "libx264", "-preset", "veryfast", "-crf", crf,
        ])
        .args(["-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", audio])
        .args(["-movflags", "+faststart", "-threads", "2"])
        .arg(&output)
        .kill_on_drop(true)
        .output();
    match tokio::time::timeout(LIMIT, run).await {
        Ok(Ok(out)) if out.status.success() => tokio::fs::read(&output).await.ok(),
        Ok(Ok(out)) => {
            tracing::warn!(
                "video compression failed: {}",
                String::from_utf8_lossy(&out.stderr)
                    .lines()
                    .next()
                    .unwrap_or("")
            );
            None
        }
        Ok(Err(e)) => {
            tracing::warn!("could not run ffmpeg: {e}");
            None
        }
        Err(_) => {
            tracing::warn!("video compression took too long; sending the original");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Quality;

    #[test]
    fn qualities_parse() {
        assert_eq!(Quality::parse("standard"), Some(Quality::Standard));
        assert_eq!(Quality::parse("hd"), Some(Quality::Hd));
        assert_eq!(Quality::parse("original"), None);
    }
}
