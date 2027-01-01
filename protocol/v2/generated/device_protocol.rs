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
pub enum CliLiveKind {
    #[serde(rename = "output")]
    Output,
    #[serde(rename = "question")]
    Question,
    #[serde(rename = "tool_started")]
    ToolStarted,
    #[serde(rename = "tool_completed")]
    ToolCompleted,
    #[serde(rename = "goal_progress")]
    GoalProgress,
    #[serde(rename = "file_change_summary")]
    FileChangeSummary,
    #[serde(rename = "error")]
    Error,
    #[serde(rename = "gap")]
    Gap,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum Opened {
    #[serde(rename = "yes")]
    Yes,
    #[serde(rename = "no")]
    No,
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum NotificationIndicator {
    #[serde(rename = "quiet")]
    Quiet,
    #[serde(rename = "attention")]
    Attention,
    #[serde(rename = "approval")]
    Approval,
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
        #[serde(rename = "workflowPlan")]
        #[serde(skip_serializing_if = "Option::is_none")]
        workflow_plan: Option<String>,
        #[serde(rename = "workflowSessionId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        workflow_session_id: Option<Identifier>,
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
    #[serde(rename = "cli_turn_offer")]
    CliTurnOffer {
        #[serde(rename = "taskId")]
        task_id: Identifier,
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
        #[serde(rename = "expiresAt")]
        expires_at: u64,
        #[serde(rename = "workspaceId")]
        workspace_id: Identifier,
        #[serde(rename = "profileId")]
        profile_id: Identifier,
        #[serde(rename = "sessionId")]
        session_id: Identifier,
        #[serde(rename = "briefingId")]
        briefing_id: Identifier,
        #[serde(rename = "briefingSha256")]
        briefing_sha256: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        adapter: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        mode: Option<String>,
        #[serde(rename = "allowNativeSubagents")]
        #[serde(skip_serializing_if = "Option::is_none")]
        allow_native_subagents: Option<bool>,
        #[serde(rename = "continueSession")]
        #[serde(skip_serializing_if = "Option::is_none")]
        continue_session: Option<bool>,
        #[serde(rename = "workflowPhase")]
        #[serde(skip_serializing_if = "Option::is_none")]
        workflow_phase: Option<String>,
        #[serde(rename = "workflowResumeId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        workflow_resume_id: Option<Identifier>,
        #[serde(rename = "runId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<Identifier>,
        #[serde(rename = "worktreeId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree_id: Option<Identifier>,
        #[serde(rename = "childId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        child_id: Option<Identifier>,
    },
    #[serde(rename = "cli_interrupt")]
    CliInterrupt {
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
    },
    #[serde(rename = "cli_interrupt_ack")]
    CliInterruptAck {
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
    },
    #[serde(rename = "cli_live")]
    CliLive {
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
        seq: u64,
        kind: CliLiveKind,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        progress: Option<u64>,
    },
    #[serde(rename = "live_credit")]
    LiveCredit {
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
        credits: u64,
    },
    #[serde(rename = "workspace_open_ide")]
    WorkspaceOpenIde {
        #[serde(rename = "workspaceId")]
        workspace_id: Identifier,
        #[serde(rename = "profileId")]
        profile_id: Identifier,
    },
    #[serde(rename = "workspace_open_ide_ack")]
    WorkspaceOpenIdeAck {
        #[serde(rename = "workspaceId")]
        workspace_id: Identifier,
        #[serde(rename = "profileId")]
        profile_id: Identifier,
        opened: Opened,
    },
    #[serde(rename = "watch_start")]
    WatchStart {
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
        #[serde(rename = "watchId")]
        watch_id: Identifier,
        epoch: u64,
        #[serde(rename = "afterSeq")]
        after_seq: u64,
    },
    #[serde(rename = "watch_stop")]
    WatchStop {
        #[serde(rename = "executionId")]
        execution_id: Identifier,
        #[serde(rename = "leaseGeneration")]
        lease_generation: u64,
        #[serde(rename = "watchId")]
        watch_id: Identifier,
        epoch: u64,
    },
    #[serde(rename = "notification_state")]
    NotificationState {
        indicator: NotificationIndicator,
        revision: u64,
    },
    #[serde(rename = "pet_state")]
    PetState {
        #[serde(skip_serializing_if = "Option::is_none")]
        enabled: Option<bool>,
        revision: u64,
        state: String,
        reason: String,
        #[serde(rename = "runId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<Identifier>,
        #[serde(rename = "stepId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        step_id: Option<Identifier>,
        #[serde(skip_serializing_if = "Option::is_none")]
        challenge: Option<Identifier>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    #[serde(rename = "pet_action")]
    PetAction {
        #[serde(rename = "requestId")]
        request_id: Identifier,
        action: String,
        #[serde(rename = "runId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<Identifier>,
        #[serde(rename = "stepId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        step_id: Option<Identifier>,
        #[serde(skip_serializing_if = "Option::is_none")]
        challenge: Option<Identifier>,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        target: Option<Identifier>,
        #[serde(rename = "attachmentId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        attachment_id: Option<Identifier>,
    },
    #[serde(rename = "pet_reply")]
    PetReply {
        #[serde(rename = "requestId")]
        request_id: Identifier,
        ok: bool,
        message: String,
        #[serde(rename = "errorCode")]
        #[serde(skip_serializing_if = "Option::is_none")]
        error_code: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        truncated: Option<bool>,
        #[serde(rename = "runId")]
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<Identifier>,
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
        && value.get("workflowPlan").map_or(true, |field| field.as_str().is_some_and(|text| text.chars().count() >= 1 && text.chars().count() <= 8192))
        && value.get("workflowSessionId").map_or(true, |field| valid_identifier(field))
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

fn valid_cli_live_kind(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("output" | "question" | "tool_started" | "tool_completed" | "goal_progress" | "file_change_summary" | "error" | "gap"))
}

fn valid_opened(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("yes" | "no"))
}

fn valid_cli_turn_offer(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("cli_turn_offer"))
        && value.get("taskId").is_some_and(|field| valid_identifier(field))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("expiresAt").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("workspaceId").is_some_and(|field| valid_identifier(field))
        && value.get("profileId").is_some_and(|field| valid_identifier(field))
        && value.get("sessionId").is_some_and(|field| valid_identifier(field))
        && value.get("briefingId").is_some_and(|field| valid_identifier(field))
        && value.get("briefingSha256").is_some_and(|field| field.as_str().is_some_and(|text| text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))))
        && value.get("adapter").map_or(true, |field| matches!(field.as_str(), Some("codex" | "agy" | "dsh")))
        && value.get("mode").map_or(true, |field| matches!(field.as_str(), Some("read_only" | "controlled_write")))
        && value.get("allowNativeSubagents").map_or(true, |field| field.is_boolean())
        && value.get("continueSession").map_or(true, |field| field.is_boolean())
        && value.get("workflowPhase").map_or(true, |field| matches!(field.as_str(), Some("plan" | "execute")))
        && value.get("workflowResumeId").map_or(true, |field| valid_identifier(field))
        && value.get("runId").map_or(true, |field| valid_identifier(field))
        && value.get("worktreeId").map_or(true, |field| valid_identifier(field))
        && value.get("childId").map_or(true, |field| valid_identifier(field))
        && (if value["mode"].as_str() == Some("controlled_write") { value.get("adapter").is_some() && value.get("runId").is_some() && value.get("worktreeId").is_some() } else { value.get("runId").is_none() && value.get("worktreeId").is_none() && value.get("allowNativeSubagents").map_or(true, |v| v.as_bool() == Some(false)) })
}

fn valid_cli_interrupt(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("cli_interrupt"))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
}

fn valid_cli_interrupt_ack(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("cli_interrupt_ack"))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
}

fn valid_cli_live(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("cli_live"))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("seq").is_some_and(|field| field.as_u64().is_some_and(|number| (0..=9007199254740991).contains(&number)))
        && value.get("kind").is_some_and(|field| valid_cli_live_kind(field))
        && value.get("text").is_some_and(|field| field.as_str().is_some_and(|text| text.chars().count() >= 1 && text.chars().count() <= 4096))
        && value.get("progress").map_or(true, |field| field.as_u64().is_some_and(|number| (0..=100).contains(&number)))
}

fn valid_live_credit(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("live_credit"))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("credits").is_some_and(|field| field.as_u64().is_some_and(|number| (0..=32768).contains(&number)))
}

fn valid_workspace_open_ide(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("workspace_open_ide"))
        && value.get("workspaceId").is_some_and(|field| valid_identifier(field))
        && value.get("profileId").is_some_and(|field| valid_identifier(field))
}

fn valid_workspace_open_ide_ack(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("workspace_open_ide_ack"))
        && value.get("workspaceId").is_some_and(|field| valid_identifier(field))
        && value.get("profileId").is_some_and(|field| valid_identifier(field))
        && value.get("opened").is_some_and(|field| valid_opened(field))
}

fn valid_watch_start(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("watch_start"))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("watchId").is_some_and(|field| valid_identifier(field))
        && value.get("epoch").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("afterSeq").is_some_and(|field| field.as_u64().is_some_and(|number| (0..=9007199254740991).contains(&number)))
}

fn valid_watch_stop(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("watch_stop"))
        && value.get("executionId").is_some_and(|field| valid_identifier(field))
        && value.get("leaseGeneration").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
        && value.get("watchId").is_some_and(|field| valid_identifier(field))
        && value.get("epoch").is_some_and(|field| field.as_u64().is_some_and(|number| (1..=9007199254740991).contains(&number)))
}

fn valid_notification_indicator(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("quiet" | "attention" | "approval"))
}

fn valid_notification_state(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("notification_state"))
        && value.get("indicator").is_some_and(|field| valid_notification_indicator(field))
        && value.get("revision").is_some_and(|field| field.as_u64().is_some_and(|number| (0..=9007199254740991).contains(&number)))
}

fn valid_pet_state(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("pet_state"))
        && value.get("enabled").map_or(true, |field| field.is_boolean())
        && value.get("revision").is_some_and(|field| field.as_u64().is_some_and(|number| (0..=9007199254740991).contains(&number)))
        && value.get("state").is_some_and(|field| matches!(field.as_str(), Some("idle" | "working" | "alert" | "success")))
        && value.get("reason").is_some_and(|field| matches!(field.as_str(), Some("quiet" | "approval" | "loop" | "priority")))
        && value.get("runId").map_or(true, |field| valid_identifier(field))
        && value.get("stepId").map_or(true, |field| valid_identifier(field))
        && value.get("challenge").map_or(true, |field| valid_identifier(field))
        && value.get("title").map_or(true, |field| field.as_str().is_some_and(|text| text.chars().count() >= 1 && text.chars().count() <= 256))
}

fn valid_pet_action(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("pet_action"))
        && value.get("requestId").is_some_and(|field| valid_identifier(field))
        && value.get("action").is_some_and(|field| matches!(field.as_str(), Some("approve" | "reject" | "add_round" | "status" | "chat" | "workflow" | "device" | "draft")))
        && value.get("runId").map_or(true, |field| valid_identifier(field))
        && value.get("stepId").map_or(true, |field| valid_identifier(field))
        && value.get("challenge").map_or(true, |field| valid_identifier(field))
        && value.get("message").map_or(true, |field| field.as_str().is_some_and(|text| text.chars().count() >= 1 && text.chars().count() <= 3200))
        && value.get("target").map_or(true, |field| valid_identifier(field))
        && value.get("attachmentId").map_or(true, |field| valid_identifier(field))
}

fn valid_pet_reply(value: &serde_json::Value) -> bool {
    value.get("type").is_some_and(|field| field.as_str() == Some("pet_reply"))
        && value.get("requestId").is_some_and(|field| valid_identifier(field))
        && value.get("ok").is_some_and(|field| field.is_boolean())
        && value.get("message").is_some_and(|field| field.as_str().is_some_and(|text| text.chars().count() >= 1 && text.chars().count() <= 3200))
        && value.get("errorCode").map_or(true, |field| matches!(field.as_str(), Some("no_model" | "budget_exhausted" | "rate_limited" | "busy" | "timeout" | "turn_unknown" | "unauthorized" | "invalid_request" | "unavailable")))
        && value.get("truncated").map_or(true, |field| field.is_boolean())
        && value.get("runId").map_or(true, |field| valid_identifier(field))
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
            Some("cli_turn_offer") => valid_cli_turn_offer(&value),
            Some("cli_interrupt") => valid_cli_interrupt(&value),
            Some("cli_interrupt_ack") => valid_cli_interrupt_ack(&value),
            Some("cli_live") => valid_cli_live(&value),
            Some("live_credit") => valid_live_credit(&value),
            Some("workspace_open_ide") => valid_workspace_open_ide(&value),
            Some("workspace_open_ide_ack") => valid_workspace_open_ide_ack(&value),
            Some("watch_start") => valid_watch_start(&value),
            Some("watch_stop") => valid_watch_stop(&value),
            Some("notification_state") => valid_notification_state(&value),
            Some("pet_state") => valid_pet_state(&value),
            Some("pet_action") => valid_pet_action(&value),
            Some("pet_reply") => valid_pet_reply(&value),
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
