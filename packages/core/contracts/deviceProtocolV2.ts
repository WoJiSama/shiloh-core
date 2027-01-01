// Generated from protocol/v2/schema.json. Run node scripts/generate-device-protocol.mjs.
export type Identifier = string

export type RiskTier = "L0_READ" | "L1_SAFE_WRITE" | "L2_CONFIRM_REQUIRED"

export type ReceiptStatus = "succeeded" | "failed" | "unknown"

export type ReceiptDisposition = "accepted" | "duplicate"

export type StreamKind = "delta" | "end"

export interface Capability {
  readonly id: Identifier
  readonly riskTier: RiskTier
}

export interface Hello {
  readonly type: "hello"
  readonly versions: readonly number[]
  readonly deviceId: Identifier
  readonly token: string
  readonly capabilities: readonly Capability[]
}

export interface Welcome {
  readonly type: "welcome"
  readonly version: 2
  readonly capabilities: readonly Capability[]
}

export interface Heartbeat {
  readonly type: "heartbeat"
  readonly sentAt: number
}

export interface Stream {
  readonly type: "stream"
  readonly streamId: Identifier
  readonly sequence: number
  readonly kind: StreamKind
  readonly text?: string
  readonly executionId: Identifier
  readonly leaseGeneration: number
}

export interface Receipt {
  readonly type: "receipt"
  readonly executionId: Identifier
  readonly leaseGeneration: number
  readonly status: ReceiptStatus
  readonly evidenceSha256: string
  readonly artifactId?: Identifier
  readonly workflowPlan?: string
  readonly workflowSessionId?: Identifier
}

export interface ReceiptAck {
  readonly type: "receipt_ack"
  readonly executionId: Identifier
  readonly leaseGeneration: number
  readonly disposition: ReceiptDisposition
}

export type JobCapability = "device.status" | "session.index" | "session.collect" | "artifact.metadata" | "cli.resume"

export interface Job {
  readonly type: "job"
  readonly taskId: Identifier
  readonly executionId: Identifier
  readonly leaseGeneration: number
  readonly workspaceId: Identifier
  readonly profileId: Identifier
  readonly expiresAt: number
  readonly capability: JobCapability
  readonly sessionId?: Identifier
  readonly artifactId?: Identifier
}

export interface Cancel {
  readonly type: "cancel"
  readonly taskId: Identifier
  readonly executionId: Identifier
  readonly leaseGeneration: number
  readonly workspaceId: Identifier
  readonly profileId: Identifier
  readonly expiresAt: number
  readonly capability: CancelCapability
  readonly jobCapability: JobCapability
  readonly jobRiskTier: RiskTier
  readonly sessionId?: Identifier
  readonly artifactId?: Identifier
}

export type CancelCapability = "cli.cancel"

export type DeviceTransport = "desktop-tauri" | "headless-daemon" | "ssh"

export interface DeviceNode {
  readonly deviceId: Identifier
  readonly name: string
  readonly platform: Identifier
  readonly transport: DeviceTransport
  readonly capabilities: readonly Capability[]
}

export type CliLiveKind = "output" | "question" | "tool_started" | "tool_completed" | "goal_progress" | "file_change_summary" | "error" | "gap"

export type Opened = "yes" | "no"

export interface CliTurnOffer {
  readonly type: "cli_turn_offer"
  readonly taskId: Identifier
  readonly executionId: Identifier
  readonly leaseGeneration: number
  readonly expiresAt: number
  readonly workspaceId: Identifier
  readonly profileId: Identifier
  readonly sessionId: Identifier
  readonly briefingId: Identifier
  readonly briefingSha256: string
  readonly adapter?: "codex" | "agy" | "dsh"
  readonly mode?: "read_only" | "controlled_write"
  readonly allowNativeSubagents?: boolean
  readonly continueSession?: boolean
  readonly workflowPhase?: "plan" | "execute"
  readonly workflowResumeId?: Identifier
  readonly runId?: Identifier
  readonly worktreeId?: Identifier
  readonly childId?: Identifier
}

export interface CliInterrupt {
  readonly type: "cli_interrupt"
  readonly executionId: Identifier
  readonly leaseGeneration: number
}

export interface CliInterruptAck {
  readonly type: "cli_interrupt_ack"
  readonly executionId: Identifier
  readonly leaseGeneration: number
}

export interface CliLive {
  readonly type: "cli_live"
  readonly executionId: Identifier
  readonly leaseGeneration: number
  readonly seq: number
  readonly kind: CliLiveKind
  readonly text: string
  readonly progress?: number
}

export interface LiveCredit {
  readonly type: "live_credit"
  readonly executionId: Identifier
  readonly leaseGeneration: number
  readonly credits: number
}

export interface WorkspaceOpenIde {
  readonly type: "workspace_open_ide"
  readonly workspaceId: Identifier
  readonly profileId: Identifier
}

export interface WorkspaceOpenIdeAck {
  readonly type: "workspace_open_ide_ack"
  readonly workspaceId: Identifier
  readonly profileId: Identifier
  readonly opened: Opened
}

export interface WatchStart {
  readonly type: "watch_start"
  readonly executionId: Identifier
  readonly leaseGeneration: number
  readonly watchId: Identifier
  readonly epoch: number
  readonly afterSeq: number
}

export interface WatchStop {
  readonly type: "watch_stop"
  readonly executionId: Identifier
  readonly leaseGeneration: number
  readonly watchId: Identifier
  readonly epoch: number
}

export type NotificationIndicator = "quiet" | "attention" | "approval"

export interface NotificationState {
  readonly type: "notification_state"
  readonly indicator: NotificationIndicator
  readonly revision: number
}

export interface PetState {
  readonly type: "pet_state"
  readonly enabled?: boolean
  readonly revision: number
  readonly state: "idle" | "working" | "alert" | "success"
  readonly reason: "quiet" | "approval" | "loop" | "priority"
  readonly runId?: Identifier
  readonly stepId?: Identifier
  readonly challenge?: Identifier
  readonly title?: string
}

export interface PetAction {
  readonly type: "pet_action"
  readonly requestId: Identifier
  readonly action: "approve" | "reject" | "add_round" | "status" | "chat" | "workflow" | "device" | "draft"
  readonly runId?: Identifier
  readonly stepId?: Identifier
  readonly challenge?: Identifier
  readonly message?: string
  readonly target?: Identifier
  readonly attachmentId?: Identifier
}

export interface PetReply {
  readonly type: "pet_reply"
  readonly requestId: Identifier
  readonly ok: boolean
  readonly message: string
  readonly errorCode?: "no_model" | "budget_exhausted" | "rate_limited" | "busy" | "timeout" | "turn_unknown" | "unauthorized" | "invalid_request" | "unavailable"
  readonly truncated?: boolean
  readonly runId?: Identifier
}

export type DeviceProtocolV2Frame = Hello | Welcome | Heartbeat | Stream | Receipt | ReceiptAck | Job | Cancel | CliTurnOffer | CliInterrupt | CliInterruptAck | CliLive | LiveCredit | WorkspaceOpenIde | WorkspaceOpenIdeAck | WatchStart | WatchStop | NotificationState | PetState | PetAction | PetReply

export const DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES = 16384

export const deviceProtocolV2Schema = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Device protocol v2",
  "oneOf": [
    {
      "$ref": "#/$defs/Hello"
    },
    {
      "$ref": "#/$defs/Welcome"
    },
    {
      "$ref": "#/$defs/Heartbeat"
    },
    {
      "$ref": "#/$defs/Stream"
    },
    {
      "$ref": "#/$defs/Receipt"
    },
    {
      "$ref": "#/$defs/ReceiptAck"
    },
    {
      "$ref": "#/$defs/Job"
    },
    {
      "$ref": "#/$defs/Cancel"
    },
    {
      "$ref": "#/$defs/CliTurnOffer"
    },
    {
      "$ref": "#/$defs/CliInterrupt"
    },
    {
      "$ref": "#/$defs/CliInterruptAck"
    },
    {
      "$ref": "#/$defs/CliLive"
    },
    {
      "$ref": "#/$defs/LiveCredit"
    },
    {
      "$ref": "#/$defs/WorkspaceOpenIde"
    },
    {
      "$ref": "#/$defs/WorkspaceOpenIdeAck"
    },
    {
      "$ref": "#/$defs/WatchStart"
    },
    {
      "$ref": "#/$defs/WatchStop"
    },
    {
      "$ref": "#/$defs/NotificationState"
    },
    {
      "$ref": "#/$defs/PetState"
    },
    {
      "$ref": "#/$defs/PetAction"
    },
    {
      "$ref": "#/$defs/PetReply"
    }
  ],
  "$defs": {
    "Identifier": {
      "type": "string",
      "pattern": "^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}(?![\\s\\S])"
    },
    "RiskTier": {
      "enum": [
        "L0_READ",
        "L1_SAFE_WRITE",
        "L2_CONFIRM_REQUIRED"
      ]
    },
    "ReceiptStatus": {
      "enum": [
        "succeeded",
        "failed",
        "unknown"
      ]
    },
    "ReceiptDisposition": {
      "enum": [
        "accepted",
        "duplicate"
      ]
    },
    "StreamKind": {
      "enum": [
        "delta",
        "end"
      ]
    },
    "Capability": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "riskTier"
      ],
      "properties": {
        "id": {
          "$ref": "#/$defs/Identifier"
        },
        "riskTier": {
          "$ref": "#/$defs/RiskTier"
        }
      }
    },
    "Hello": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "versions",
        "deviceId",
        "token",
        "capabilities"
      ],
      "properties": {
        "type": {
          "const": "hello"
        },
        "versions": {
          "type": "array",
          "minItems": 1,
          "maxItems": 8,
          "uniqueItems": true,
          "items": {
            "type": "integer",
            "minimum": 1,
            "maximum": 65535
          }
        },
        "deviceId": {
          "$ref": "#/$defs/Identifier"
        },
        "token": {
          "type": "string",
          "minLength": 1,
          "maxLength": 512,
          "pattern": "^[!-~]+(?![\\s\\S])"
        },
        "capabilities": {
          "type": "array",
          "maxItems": 32,
          "items": {
            "$ref": "#/$defs/Capability"
          }
        }
      }
    },
    "Welcome": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "version",
        "capabilities"
      ],
      "properties": {
        "type": {
          "const": "welcome"
        },
        "version": {
          "const": 2
        },
        "capabilities": {
          "type": "array",
          "maxItems": 32,
          "items": {
            "$ref": "#/$defs/Capability"
          }
        }
      }
    },
    "Heartbeat": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "sentAt"
      ],
      "properties": {
        "type": {
          "const": "heartbeat"
        },
        "sentAt": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        }
      }
    },
    "Stream": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "streamId",
        "sequence",
        "kind",
        "executionId",
        "leaseGeneration"
      ],
      "properties": {
        "type": {
          "const": "stream"
        },
        "streamId": {
          "$ref": "#/$defs/Identifier"
        },
        "sequence": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "kind": {
          "$ref": "#/$defs/StreamKind"
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 4096
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        }
      },
      "if": {
        "properties": {
          "kind": {
            "const": "delta"
          }
        }
      },
      "then": {
        "required": [
          "text"
        ]
      },
      "else": {
        "not": {
          "required": [
            "text"
          ]
        }
      }
    },
    "Receipt": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "executionId",
        "leaseGeneration",
        "status",
        "evidenceSha256"
      ],
      "properties": {
        "type": {
          "const": "receipt"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "status": {
          "$ref": "#/$defs/ReceiptStatus"
        },
        "evidenceSha256": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}(?![\\s\\S])"
        },
        "artifactId": {
          "$ref": "#/$defs/Identifier"
        },
        "workflowPlan": {
          "type": "string",
          "minLength": 1,
          "maxLength": 8192
        },
        "workflowSessionId": {
          "$ref": "#/$defs/Identifier"
        }
      }
    },
    "ReceiptAck": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "executionId",
        "leaseGeneration",
        "disposition"
      ],
      "properties": {
        "type": {
          "const": "receipt_ack"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "disposition": {
          "$ref": "#/$defs/ReceiptDisposition"
        }
      }
    },
    "JobCapability": {
      "enum": [
        "device.status",
        "session.index",
        "session.collect",
        "artifact.metadata",
        "cli.resume"
      ]
    },
    "Job": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "taskId",
        "executionId",
        "leaseGeneration",
        "workspaceId",
        "profileId",
        "expiresAt",
        "capability"
      ],
      "properties": {
        "type": {
          "const": "job"
        },
        "taskId": {
          "$ref": "#/$defs/Identifier"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "workspaceId": {
          "$ref": "#/$defs/Identifier"
        },
        "profileId": {
          "$ref": "#/$defs/Identifier"
        },
        "expiresAt": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "capability": {
          "$ref": "#/$defs/JobCapability"
        },
        "sessionId": {
          "$ref": "#/$defs/Identifier"
        },
        "artifactId": {
          "$ref": "#/$defs/Identifier"
        }
      }
    },
    "Cancel": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "taskId",
        "executionId",
        "leaseGeneration",
        "workspaceId",
        "profileId",
        "expiresAt",
        "capability",
        "jobCapability",
        "jobRiskTier"
      ],
      "properties": {
        "type": {
          "const": "cancel"
        },
        "taskId": {
          "$ref": "#/$defs/Identifier"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "workspaceId": {
          "$ref": "#/$defs/Identifier"
        },
        "profileId": {
          "$ref": "#/$defs/Identifier"
        },
        "expiresAt": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "capability": {
          "$ref": "#/$defs/CancelCapability"
        },
        "jobCapability": {
          "$ref": "#/$defs/JobCapability"
        },
        "jobRiskTier": {
          "$ref": "#/$defs/RiskTier"
        },
        "sessionId": {
          "$ref": "#/$defs/Identifier"
        },
        "artifactId": {
          "$ref": "#/$defs/Identifier"
        }
      }
    },
    "CancelCapability": {
      "enum": [
        "cli.cancel"
      ]
    },
    "DeviceTransport": {
      "enum": [
        "desktop-tauri",
        "headless-daemon",
        "ssh"
      ]
    },
    "DeviceNode": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "deviceId",
        "name",
        "platform",
        "transport",
        "capabilities"
      ],
      "properties": {
        "deviceId": {
          "$ref": "#/$defs/Identifier"
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64
        },
        "platform": {
          "$ref": "#/$defs/Identifier"
        },
        "transport": {
          "$ref": "#/$defs/DeviceTransport"
        },
        "capabilities": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Capability"
          },
          "maxItems": 64,
          "uniqueItems": true
        }
      }
    },
    "CliLiveKind": {
      "enum": [
        "output",
        "question",
        "tool_started",
        "tool_completed",
        "goal_progress",
        "file_change_summary",
        "error",
        "gap"
      ]
    },
    "Opened": {
      "enum": [
        "yes",
        "no"
      ]
    },
    "CliTurnOffer": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "taskId",
        "executionId",
        "leaseGeneration",
        "expiresAt",
        "workspaceId",
        "profileId",
        "sessionId",
        "briefingId",
        "briefingSha256"
      ],
      "properties": {
        "type": {
          "const": "cli_turn_offer"
        },
        "taskId": {
          "$ref": "#/$defs/Identifier"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "expiresAt": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "workspaceId": {
          "$ref": "#/$defs/Identifier"
        },
        "profileId": {
          "$ref": "#/$defs/Identifier"
        },
        "sessionId": {
          "$ref": "#/$defs/Identifier"
        },
        "briefingId": {
          "$ref": "#/$defs/Identifier"
        },
        "briefingSha256": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}(?![\\s\\S])"
        },
        "adapter": {
          "type": "string",
          "enum": [
            "codex",
            "agy",
            "dsh"
          ]
        },
        "mode": {
          "type": "string",
          "enum": [
            "read_only",
            "controlled_write"
          ]
        },
        "allowNativeSubagents": {
          "type": "boolean"
        },
        "continueSession": {
          "type": "boolean"
        },
        "workflowPhase": {
          "type": "string",
          "enum": [
            "plan",
            "execute"
          ]
        },
        "workflowResumeId": {
          "$ref": "#/$defs/Identifier"
        },
        "runId": {
          "$ref": "#/$defs/Identifier"
        },
        "worktreeId": {
          "$ref": "#/$defs/Identifier"
        },
        "childId": {
          "$ref": "#/$defs/Identifier"
        }
      },
      "if": {
        "required": [
          "mode"
        ],
        "properties": {
          "mode": {
            "const": "controlled_write"
          }
        }
      },
      "then": {
        "required": [
          "adapter",
          "runId",
          "worktreeId"
        ]
      },
      "else": {
        "allOf": [
          {
            "not": {
              "required": [
                "runId"
              ]
            }
          },
          {
            "not": {
              "required": [
                "worktreeId"
              ]
            }
          }
        ],
        "properties": {
          "allowNativeSubagents": {
            "const": false
          }
        }
      }
    },
    "CliInterrupt": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "executionId",
        "leaseGeneration"
      ],
      "properties": {
        "type": {
          "const": "cli_interrupt"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        }
      }
    },
    "CliInterruptAck": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "executionId",
        "leaseGeneration"
      ],
      "properties": {
        "type": {
          "const": "cli_interrupt_ack"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        }
      }
    },
    "CliLive": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "executionId",
        "leaseGeneration",
        "seq",
        "kind",
        "text"
      ],
      "properties": {
        "type": {
          "const": "cli_live"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "seq": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "kind": {
          "$ref": "#/$defs/CliLiveKind"
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 4096
        },
        "progress": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100
        }
      }
    },
    "LiveCredit": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "executionId",
        "leaseGeneration",
        "credits"
      ],
      "properties": {
        "type": {
          "const": "live_credit"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "credits": {
          "type": "integer",
          "minimum": 0,
          "maximum": 32768
        }
      }
    },
    "WorkspaceOpenIde": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "workspaceId",
        "profileId"
      ],
      "properties": {
        "type": {
          "const": "workspace_open_ide"
        },
        "workspaceId": {
          "$ref": "#/$defs/Identifier"
        },
        "profileId": {
          "$ref": "#/$defs/Identifier"
        }
      }
    },
    "WorkspaceOpenIdeAck": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "workspaceId",
        "profileId",
        "opened"
      ],
      "properties": {
        "type": {
          "const": "workspace_open_ide_ack"
        },
        "workspaceId": {
          "$ref": "#/$defs/Identifier"
        },
        "profileId": {
          "$ref": "#/$defs/Identifier"
        },
        "opened": {
          "$ref": "#/$defs/Opened"
        }
      }
    },
    "WatchStart": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "executionId",
        "leaseGeneration",
        "watchId",
        "epoch",
        "afterSeq"
      ],
      "properties": {
        "type": {
          "const": "watch_start"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "watchId": {
          "$ref": "#/$defs/Identifier"
        },
        "epoch": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "afterSeq": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        }
      }
    },
    "WatchStop": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "executionId",
        "leaseGeneration",
        "watchId",
        "epoch"
      ],
      "properties": {
        "type": {
          "const": "watch_stop"
        },
        "executionId": {
          "$ref": "#/$defs/Identifier"
        },
        "leaseGeneration": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "watchId": {
          "$ref": "#/$defs/Identifier"
        },
        "epoch": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        }
      }
    },
    "NotificationIndicator": {
      "enum": [
        "quiet",
        "attention",
        "approval"
      ]
    },
    "NotificationState": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "indicator",
        "revision"
      ],
      "properties": {
        "type": {
          "const": "notification_state"
        },
        "indicator": {
          "$ref": "#/$defs/NotificationIndicator"
        },
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        }
      }
    },
    "PetState": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "revision",
        "state",
        "reason"
      ],
      "properties": {
        "type": {
          "const": "pet_state"
        },
        "enabled": {
          "type": "boolean"
        },
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "state": {
          "type": "string",
          "enum": [
            "idle",
            "working",
            "alert",
            "success"
          ]
        },
        "reason": {
          "type": "string",
          "enum": [
            "quiet",
            "approval",
            "loop",
            "priority"
          ]
        },
        "runId": {
          "$ref": "#/$defs/Identifier"
        },
        "stepId": {
          "$ref": "#/$defs/Identifier"
        },
        "challenge": {
          "$ref": "#/$defs/Identifier"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256
        }
      }
    },
    "PetAction": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "requestId",
        "action"
      ],
      "properties": {
        "type": {
          "const": "pet_action"
        },
        "requestId": {
          "$ref": "#/$defs/Identifier"
        },
        "action": {
          "type": "string",
          "enum": [
            "approve",
            "reject",
            "add_round",
            "status",
            "chat",
            "workflow",
            "device",
            "draft"
          ]
        },
        "runId": {
          "$ref": "#/$defs/Identifier"
        },
        "stepId": {
          "$ref": "#/$defs/Identifier"
        },
        "challenge": {
          "$ref": "#/$defs/Identifier"
        },
        "message": {
          "type": "string",
          "minLength": 1,
          "maxLength": 3200
        },
        "target": {
          "$ref": "#/$defs/Identifier"
        },
        "attachmentId": {
          "$ref": "#/$defs/Identifier"
        }
      }
    },
    "PetReply": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "type",
        "requestId",
        "ok",
        "message"
      ],
      "properties": {
        "type": {
          "const": "pet_reply"
        },
        "requestId": {
          "$ref": "#/$defs/Identifier"
        },
        "ok": {
          "type": "boolean"
        },
        "message": {
          "type": "string",
          "minLength": 1,
          "maxLength": 3200
        },
        "errorCode": {
          "type": "string",
          "enum": [
            "no_model",
            "budget_exhausted",
            "rate_limited",
            "busy",
            "timeout",
            "turn_unknown",
            "unauthorized",
            "invalid_request",
            "unavailable"
          ]
        },
        "truncated": {
          "type": "boolean"
        },
        "runId": {
          "$ref": "#/$defs/Identifier"
        }
      }
    }
  },
  "x-max-frame-bytes": 16384
} as const
