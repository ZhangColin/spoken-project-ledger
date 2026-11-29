import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { accountsTable } from "./accounts";

export const aiCredentialsTable = pgTable("ai_credentials", {
  ownerId: text("owner_id")
    .primaryKey()
    .references(() => accountsTable.id, { onDelete: "cascade" }),
  provider: text("provider").notNull().default("openai"),
  encryptedKey: text("encrypted_key").notNull(),
  nonce: text("nonce").notNull(),
  authTag: text("auth_tag").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type AiCredential = typeof aiCredentialsTable.$inferSelect;
