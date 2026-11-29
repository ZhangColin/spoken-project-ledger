import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { accountsTable } from "./accounts";

export const mcpAuthorizationsTable = pgTable(
  "mcp_authorizations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => accountsTable.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    resource: text("resource").notNull(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    index("mcp_authorizations_owner_client").on(table.ownerId, table.clientId),
  ],
);

export const mcpAuthorizationCodesTable = pgTable(
  "mcp_authorization_codes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => accountsTable.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    responseState: text("response_state").notNull(),
    resource: text("resource").notNull(),
    scopes: text("scopes").array().notNull(),
    codeChallenge: text("code_challenge").notNull(),
    csrfHash: text("csrf_hash").notNull(),
    codeHash: text("code_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("mcp_authorization_codes_csrf_hash").on(table.csrfHash),
    uniqueIndex("mcp_authorization_codes_code_hash").on(table.codeHash),
    index("mcp_authorization_codes_owner_expiry").on(table.ownerId, table.expiresAt),
  ],
);

export const mcpOAuthLoginIntentsTable = pgTable(
  "mcp_oauth_login_intents",
  {
    ticketHash: text("ticket_hash").primaryKey(),
    clientId: text("client_id").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    responseState: text("response_state").notNull(),
    resource: text("resource").notNull(),
    scopes: text("scopes").array().notNull(),
    codeChallenge: text("code_challenge").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (table) => [
    index("mcp_oauth_login_intents_expiry").on(table.expiresAt),
  ],
);

export const mcpAccessTokensTable = pgTable(
  "mcp_access_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    authorizationId: uuid("authorization_id")
      .notNull()
      .references(() => mcpAuthorizationsTable.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => accountsTable.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    resource: text("resource").notNull(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    index("mcp_access_tokens_owner_client").on(table.ownerId, table.clientId),
    index("mcp_access_tokens_authorization").on(table.authorizationId),
  ],
);

export const mcpRefreshTokensTable = pgTable(
  "mcp_refresh_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    authorizationId: uuid("authorization_id")
      .notNull()
      .references(() => mcpAuthorizationsTable.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => accountsTable.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    index("mcp_refresh_tokens_owner_client").on(table.ownerId, table.clientId),
    index("mcp_refresh_tokens_authorization").on(table.authorizationId),
  ],
);

export const mcpToolRequestsTable = pgTable(
  "mcp_tool_requests",
  {
    ownerId: text("owner_id")
      .notNull()
      .references(() => accountsTable.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    requestId: text("request_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    result: jsonb("result").$type<Record<string, unknown>>().notNull(),
    ledgerRevision: integer("ledger_revision").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("mcp_tool_requests_owner_client_request").on(
      table.ownerId,
      table.clientId,
      table.requestId,
    ),
    index("mcp_tool_requests_created").on(table.createdAt),
  ],
);
