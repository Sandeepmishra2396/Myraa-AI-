/**
 * MYRAA — RemoteTypes (Phase 7 + Multi-Device Architecture)
 *
 * Core type definitions for Remote Voice Companion:
 *   - Device roles and permission contracts
 *   - Ephemeral pairing requests, sessions, and lockouts
 *   - Device tokens and active remote sessions
 *   - Emergency stop state and audit structures
 *   - Remote WebSocket protocol messages
 *
 * Multi-Device Extension (additive, non-breaking):
 *   - ProductType: first-class product identity
 *     PHONE ≠ REMOTE DESKTOP. SAME ACCOUNT ≠ AUTOMATIC REMOTE CONNECTION.
 *   - PairedDevice.productType: optional field (migration-compatible)
 */

export type DeviceRole = "read_only" | "standard" | "admin";

export type DeviceType = "mobile" | "tablet" | "browser" | "desktop_client";

/**
 * First-class product type — distinct from DeviceRole and DeviceType.
 *
 * MYRAA_MOBILE  — Android app; phone-local capabilities; fully independent.
 * MYRAA_DESKTOP — Electron/Windows app; desktop-local capabilities; fully independent.
 * MYRAA_BROWSER — Web companion tab; browser-scoped capabilities.
 *
 * This is the canonical discriminator for device engine routing.
 * DeviceType is preserved for wire-protocol compatibility.
 */
export type ProductType = "MYRAA_MOBILE" | "MYRAA_DESKTOP" | "MYRAA_BROWSER";

export interface PairedDevice {
  id: string;               // Unique device UUID
  name: string;             // Friendly name e.g. "Sandeep's iPhone"
  deviceType: DeviceType;
  /** First-class product type. Optional during migration — inferred from deviceType/userAgent if absent. */
  productType?: ProductType;
  /** Canonical owner operator ID who paired/owns this device (e.g. "local_operator"). */
  ownerId?: string;
  role: DeviceRole;
  roleExplicit?: boolean;   // True when role was explicitly assigned/recovered from signed claims
  tokenHash: string;        // SHA-256 hash of the issued device token
  pairedAt: string;         // ISO timestamp
  lastSeenAt: string;       // ISO timestamp
  lastIp?: string;
  userAgent?: string;
  revoked: boolean;
  revokedAt?: string;
  revokedReason?: string;
}

export interface PairingSession {
  code: string;             // 6-character alphanumeric uppercase PIN, e.g. "SR8492"
  createdAt: number;        // Epoch ms
  expiresAt: number;        // Epoch ms (5 minutes from creation)
  consumed: boolean;
  consumedByDeviceId?: string;
  createdByIp: string;
  createdByOwnerId?: string;
  isBootstrap?: boolean;
}

export interface PairingAttemptRecord {
  failedAttempts: number;
  lastAttemptAt: number;
  lockedUntil?: number;     // Lockout timestamp if failedAttempts >= MAX_FAILED_ATTEMPTS
}

export interface RemoteSession {
  sessionId: string;
  deviceId: string;
  deviceName: string;
  role: DeviceRole;
  connectedAt: string;
  lastHeartbeatAt: string;
  ipAddress: string;
  userAgent: string;
  authenticated: boolean;
}

export interface SafeConversationTurn {
  role: "user" | "model";
  text: string;
  timestamp?: string;
}

export interface SafeActiveTaskMetadata {
  taskId: string;
  title?: string;
  status: "pending" | "running" | "completed" | "failed" | "paused";
  stepIndex?: number;
  updatedAt: string;
}

export interface RemoteSessionSnapshot {
  deviceId: string;
  deviceType: DeviceType;
  sessionId: string;
  conversationId: string;
  taskId?: string;
  recentContext: SafeConversationTurn[];
  activeTaskMetadata?: SafeActiveTaskMetadata | null;
  connectionState: string;
  geminiState: string;
  lastHeartbeat: string;
  lastGeminiTimestamp: string | null;
  lastCloseCode?: number | null;
  lastFailureClass?: string;
  reconnectAttempt?: number;
  version: number;
  updatedAt: string;
}

export interface EmergencyStopState {
  active: boolean;
  triggeredAt?: string;
  triggeredBy?: {
    source: "remote_device" | "desktop_ui" | "tool" | "rest_api";
    deviceId?: string;
    deviceName?: string;
    ipAddress?: string;
  };
  reason?: string;
  resetAt?: string;
  resetBy?: string;
}

export interface RemoteVoiceMessage {
  type: "auth" | "audio" | "ping" | "pong" | "emergency_stop" | "text_command";
  token?: string;
  audio?: string;           // Base64 PCM16
  text?: string;
  timestamp?: string;
}

// ---------------------------------------------------------------------------
// Security Configuration Constants
// ---------------------------------------------------------------------------

export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;       // 5 minutes
export const PAIRING_MAX_FAILED_ATTEMPTS = 5;            // Lockout after 5 failed attempts
export const PAIRING_LOCKOUT_DURATION_MS = 10 * 60 * 1000; // 10 minutes lockout
export const MAX_REMOTE_MESSAGE_SIZE = 256 * 1024;      // 256 KB max WebSocket message
export const MAX_AUDIO_FRAME_SIZE = 64 * 1024;          // 64 KB max PCM chunk
export const REMOTE_SESSION_HEARTBEAT_TIMEOUT_MS = 60 * 1000; // 60 seconds
export const DEFAULT_DEVICE_ROLE: DeviceRole = "standard";
export const MAX_SNAPSHOT_CONTEXT_TURNS = 10;
export const MAX_SNAPSHOT_TURN_CHARS = 500;

