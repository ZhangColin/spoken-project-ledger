import { sql } from "drizzle-orm";
import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { accountsTable } from "./accounts";

export const ledgerSharesTable = pgTable(
  "ledger_shares",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => accountsTable.id, { onDelete: "cascade" }),
    granteeId: text("grantee_id").notNull(),
    permissions: text("permissions").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
  },
  (table) => [
    uniqueIndex("ledger_shares_active_owner_grantee")
      .on(table.ownerId, table.granteeId)
      .where(sql`${table.revokedAt} IS NULL`),
    index("ledger_shares_grantee_active").on(table.granteeId, table.revokedAt),
  ],
);

export const ledgerShareAuditTable = pgTable(
  "ledger_share_audit",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ledgerOwnerId: text("ledger_owner_id")
      .notNull()
      .references(() => accountsTable.id, { onDelete: "cascade" }),
    actorId: text("actor_id").notNull(),
    shareId: uuid("share_id").references(() => ledgerSharesTable.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    requestId: text("request_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("ledger_share_audit_owner_request").on(table.ledgerOwnerId, table.requestId),
    index("ledger_share_audit_owner_created").on(table.ledgerOwnerId, table.createdAt.desc()),
  ],
);

export type LedgerShare = typeof ledgerSharesTable.$inferSelect;
export type LedgerShareAudit = typeof ledgerShareAuditTable.$inferSelect;
