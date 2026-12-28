// Generated from protocol/v2/schema.json. Run node scripts/generate-device-protocol.mjs.
pub type Identifier = String;

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum RiskTier {
    #[serde(rename = "L0_READ")]
    L0Read,
    #[serde(rename = "L1_SAFE_WRITE")]
    L1SafeWrite,
    #[serde(rename = "L2_CONFIRM_REQUIRED")]
    L2ConfirmRequired,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum ReceiptStatus {
    #[serde(rename = "succeeded")]
    Succeeded,
    #[serde(rename = "failed")]
    Failed,
    #[serde(rename = "unknown")]
    Unknown,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum ReceiptDisposition {
    #[serde(rename = "accepted")]
    Accepted,
    #[serde(rename = "duplicate")]
    Duplicate,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum StreamKind {
    #[serde(rename = "delta")]
    Delta,
    #[serde(rename = "end")]
    End,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capability {
    pub id: Identifier,
    #[serde(rename = "riskTier")]
    pub risk_tier: RiskTier,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum JobCapability {
    #[serde(rename = "device.status")]
    DeviceStatus,
    #[serde(rename = "session.index")]
    SessionIndex,
    #[serde(rename = "session.collect")]
    SessionCollect,
    #[serde(rename = "artifact.metadata")]
    ArtifactMetadata,
    #[serde(rename = "cli.resume")]
    CliResume,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum CancelCapability {
    #[serde(rename = "cli.cancel")]
    CliCancel,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum DeviceTransport {
    #[serde(rename = "desktop-tauri")]
    DesktopTauri,
    #[serde(rename = "headless-daemon")]
    HeadlessDaemon,
    #[serde(rename = "ssh")]
    Ssh,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceNode {
    #[serde(rename = "deviceId")]
    pub device_id: Identifier,
    pub name: String,
    pub platform: Identifier,
    pub transport: DeviceTransport,
    pub capabilities: Vec<Capability>,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum DeviceProtocolV2Frame {
    #[serde(rename = "hello")]
    Hello {
        versions: Vec<u64>,
        #[serde(rename = "deviceId")]
        device_id: Identifier,
        token: String,
        capabilities: Vec<Capability>,
    },
    #[serde(rename = "welcome")]
    Welcome {
        version: u64,
        capabilities: Vec<Capability>,
    },
    #[serde(rename = "heartbeat")]
    Heartbeat {
        #[serde(rename = "sentAt")]
        sent_at: u64,
    },
    #[serde(rename = "stream")]
    Stream {
        #[serde(rename = "streamId")]
        stream_id: Identifier,
        sequence: u64,
        kind: StreamKind,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
    },
    #[serde(rename = "receipt")]
    Receipt {
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
        status: ReceiptStatus,
        #[serde(rename = "evidenceSha256")]
        evidence_sha256: String,
        #[serde(rename = "artifactId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        artifact_id: Option<Identifier>,
    },
    #[serde(rename = "receipt_ack")]
    ReceiptAck {
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
        disposition: ReceiptDisposition,
    },
    #[serde(rename = "job")]
    Job {
        #[serde(rename = "taskId")]
        task_id: Identifier,
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
        #[serde(rename = "workspaceId")]
        workspace_id: Identifier,
        #[serde(rename = "profileId")]
        profile_id: Identifier,
        #[serde(rename = "expiresAt")]
        expires_at: u64,
        capability: JobCapability,
        #[serde(rename = "sessionId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<Identifier>,
        #[serde(rename = "artifactId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        artifact_id: Option<Identifier>,
    },
    #[serde(rename = "cancel")]
    Cancel {
        #[serde(rename = "taskId")]
        task_id: Identifier,
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
        #[serde(rename = "workspaceId")]
        workspace_id: Identifier,
        #[serde(rename = "profileId")]
        profile_id: Identifier,
        #[serde(rename = "expiresAt")]
        expires_at: u64,
        capability: CancelCapability,
        #[serde(rename = "jobCapability")]
        job_capability: JobCapability,
        #[serde(rename = "jobRiskTier")]
        job_risk_tier: RiskTier,
        #[serde(rename = "sessionId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<Identifier>,
        #[serde(rename = "artifactId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        artifact_id: Option<Identifier>,
    },
}

pub const DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES: usize = 16384;

fn valid_identifier(value: &serde_json::Value) -> bool {
    value.as_str().is_some_and(|text| text.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) && text.len() <= 128 && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte)))
}

fn valid_risk_tier(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("L0_READ" | "L1_SAFE_WRITE" | "L2_CONFIRM_REQUIRED"))
}

fn valid_receipt_status(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("succeeded" | "failed" | "unknown"))
}

fn valid_receipt_disposition(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("accepted" | "duplicate"))
}

fn valid_stream_kind(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("delta" | "end"))
}

fn valid_capability(value: &serde_json::Value) -> bool {
    value.get("id").is_some_and(|field| valid_identifier(field))
        && value.get("riskTier").is_some_and(|field| valid_risk_tier(field))
}

fn valid_hello(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("hello"))
        && value.get("versions").is_some_and(|field| field.as_array().is_some_and(|items| items.len() >= 1 && items.len() <= 8 && items.iter().enumerate().all(|(index, item)| !items[..index].contains(item)) && items.iter().all(|item| item.as_u64().is_some_and(|number| (1..=65535).contains(&number)))))
        && value.get("deviceId").is_some_and(|field| valid_identifier(field))
        && value.get("token").is_some_and(|field| field.as_str().is_some_and(|text| text.chars().count() >= 1 && text.chars().count() <= 512 && text.bytes().all(|byte| (b'!'..=b'~').contains(&byte))))
        && value.get("capabilities").is_some_and(|field| field.as_array().is_some_and(|items| items.len() <= 32 && items.iter().all(|item| valid_capability(item))))
}

fn valid_welcome(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("welcome"))
        && value.get("version").is_some_and(|field| field.as_u64() == Some(2))
        && value.get("capabilities").is_some_and(|field| field.as_array().is_some_and(|items| items.len() <= 32 && items.iter().all(|item| valid_capability(item))))
}

fn valid_heartbeat(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("heartbeat"))
        && value.get("sentAt").is_some_and(|field| field.as_u64().is_some_and(|number| (0..=9007199254740991).contains(&number)))
}

fn valid_stream(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("stream"))
        && value.get("streamId").is_some_and(|field| valid_identifier(field))
        && value.get("sequence").is_some_and(|field| field.as_u64().is_some_and(|number| (0..=9007199254740991).contains(&number)))
        && value.get("kind").is_some_and(|field| valid_stream_kind(field))
        && value.get("text").map_or(true, |field| field.as_str().is_some_and(|text| text.chars().count() >= 1 && text.chars().count() <= 4096))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && (if value["kind"].as_str() == Some("delta") { value.get("text").is_some() } else { value.get("text").is_none() })
}

fn valid_receipt(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("receipt"))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("status").is_some_and(|field| valid_receipt_status(field))
        && value.get("evidenceSha256").is_some_and(|field| field.as_str().is_some_and(|text| text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))))
        && value.get("artifactId").map_or(true, |field| valid_identifier(field))
}

fn valid_receipt_ack(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("receipt_ack"))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("disposition").is_some_and(|field| valid_receipt_disposition(field))
}

fn valid_job_capability(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("device.status" | "session.index" | "session.collect" | "artifact.metadata" | "cli.resume"))
}

fn valid_job(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("job"))
        && value.get("taskId").is_some_and(|field| valid_identifier(field))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("workspaceId").is_some_and(|field| valid_identifier(field))
        && value.get("profileId").is_some_and(|field| valid_identifier(field))
        && value.get("expiresAt").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("capability").is_some_and(|field| valid_job_capability(field))
        && value.get("sessionId").map_or(true, |field| valid_identifier(field))
        && value.get("artifactId").map_or(true, |field| valid_identifier(field))
}

fn valid_cancel(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("cancel"))
        && value.get("taskId").is_some_and(|field| valid_identifier(field))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("workspaceId").is_some_and(|field| valid_identifier(field))
        && value.get("profileId").is_some_and(|field| valid_identifier(field))
        && value.get("expiresAt").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("capability").is_some_and(|field| valid_cancel_capability(field))
        && value.get("jobCapability").is_some_and(|field| valid_job_capability(field))
        && value.get("jobRiskTier").is_some_and(|field| valid_risk_tier(field))
        && value.get("sessionId").map_or(true, |field| valid_identifier(field))
        && value.get("artifactId").map_or(true, |field| valid_identifier(field))
}

fn valid_cancel_capability(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("cli.cancel"))
}

fn valid_device_transport(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("desktop-tauri" | "headless-daemon" | "ssh"))
}

fn valid_device_node(value: &serde_json::Value) -> bool {
    value.get("deviceId").is_some_and(|field| valid_identifier(field))
        && value.get("name").is_some_and(|field| field.as_str().is_some_and(|text| text.chars().count() >= 1 && text.chars().count() <= 64))
        && value.get("platform").is_some_and(|field| valid_identifier(field))
        && value.get("transport").is_some_and(|field| valid_device_transport(field))
        && value.get("capabilities").is_some_and(|field| field.as_array().is_some_and(|items| items.len() <= 64 && items.iter().enumerate().all(|(index, item)| !items[..index].contains(item)) && items.iter().all(|item| valid_capability(item))))
}

impl DeviceProtocolV2Frame {
    pub fn decode(raw: &str) -> serde_json::Result<Self> {
        let invalid = || <serde_json::Error as serde::de::Error>::custom("invalid device protocol v2 frame");
        if raw.len() > DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES { return Err(invalid()); }
        let value: serde_json::Value = serde_json::from_str(raw)?;
        let valid = match value.get("type").and_then(serde_json::Value::as_str) {
            Some("hello") => valid_hello(&value),
            Some("welcome") => valid_welcome(&value),
            Some("heartbeat") => valid_heartbeat(&value),
            Some("stream") => valid_stream(&value),
            Some("receipt") => valid_receipt(&value),
            Some("receipt_ack") => valid_receipt_ack(&value),
            Some("job") => valid_job(&value),
            Some("cancel") => valid_cancel(&value),
            _ => false,
        };
        if !valid { return Err(invalid()); }
        serde_json::from_str(raw)
    }
}

#[cfg(test)]
mod tests {
    use super::DeviceProtocolV2Frame;
    use serde_json::Value;

    #[test]
    fn shared_samples_roundtrip() {
        let samples: Value = serde_json::from_str(include_str!("../samples.json")).unwrap();
        for sample in samples["valid"].as_array().unwrap() {
            let frame: DeviceProtocolV2Frame = DeviceProtocolV2Frame::decode(&sample.to_string()).unwrap();
            assert_eq!(serde_json::to_value(&frame).unwrap(), *sample);
        }
    }

    #[test]
    fn rejects_invalid_frames() {
        let samples: Value = serde_json::from_str(include_str!("../samples.json")).unwrap();
        for sample in samples["invalidShape"].as_array().unwrap().iter().chain(samples["invalidValues"].as_array().unwrap()) {
            assert!(DeviceProtocolV2Frame::decode(&sample.to_string()).is_err());
        }
    }
}
