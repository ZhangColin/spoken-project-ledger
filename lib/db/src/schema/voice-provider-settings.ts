import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { accountsTable } from "./accounts";

export const voiceProviderSettingsTable = pgTable("voice_provider_settings", {
  ownerId: text("owner_id")
    .primaryKey()
    .references(() => accountsTable.id, { onDelete: "cascade" }),
  baseUrl: text("base_url").notNull(),
  model: text("model").notNull(),
  transcriptionMode: text("transcription_mode").notNull(),
  transcriptionBaseUrl: text("transcription_base_url").notNull().default(""),
  transcriptionModel: text("transcription_model").notNull().default(""),
  separateTranscription: boolean("separate_transcription").notNull().default(false),
  shareTranscriptionKey: boolean("share_transcription_key").notNull().default(true),
  // Historical column names stay in place; the application stores the account's
  // provider values directly and leaves the nonce/tag fields empty.
  encryptedApiKey: text("encrypted_api_key").notNull(),
  apiKeyNonce: text("api_key_nonce").notNull(),
  apiKeyAuthTag: text("api_key_auth_tag").notNull(),
  encryptedTranscriptionKey: text("encrypted_transcription_key"),
  transcriptionKeyNonce: text("transcription_key_nonce"),
  transcriptionKeyAuthTag: text("transcription_key_auth_tag"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check(
    "voice_provider_settings_transcription_mode_check",
    sql`${table.transcriptionMode} IN ('compatible', 'deepseek-asr')`,
  ),
  check("voice_provider_settings_transcription_key_parts_check", sql`
    (${table.shareTranscriptionKey} AND
      ${table.encryptedTranscriptionKey} IS NULL AND
      ${table.transcriptionKeyNonce} IS NULL AND
      ${table.transcriptionKeyAuthTag} IS NULL)
    OR
    (NOT ${table.shareTranscriptionKey} AND
      ${table.encryptedTranscriptionKey} IS NOT NULL AND
      ${table.transcriptionKeyNonce} IS NOT NULL AND
      ${table.transcriptionKeyAuthTag} IS NOT NULL)
  `),
]);

export type VoiceProviderSettingsRow = typeof voiceProviderSettingsTable.$inferSelect;
