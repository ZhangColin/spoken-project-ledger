import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { accountsTable } from "./accounts";

export const appAuthIdentityTable = pgTable("app_auth_identity", {
  identityKey: text("identity_key").primaryKey(),
  ownerId: text("owner_id")
    .notNull()
    .unique()
    .references(() => accountsTable.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("app_auth_identity_single_owner_check", sql`${table.identityKey} = 'single-owner'`),
]);

export const appAuthSessionsTable = pgTable(
  "app_auth_sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => accountsTable.id, { onDelete: "cascade" }),
    authVersion: text("auth_version").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("app_auth_sessions_owner_idx").on(table.ownerId)],
);

export type AppAuthIdentity = typeof appAuthIdentityTable.$inferSelect;
export type AppAuthSession = typeof appAuthSessionsTable.$inferSelect;
