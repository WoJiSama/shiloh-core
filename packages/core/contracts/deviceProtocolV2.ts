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

export type DeviceProtocolV2Frame = Hello | Welcome | Heartbeat | Stream | Receipt | ReceiptAck | Job | Cancel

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
    }
  },
  "x-max-frame-bytes": 16384
} as const
