import { defineConfig } from "drizzle-kit";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL, ensure the database is provisioned");
}

export default defineConfig({
  // Must stay relative: drizzle-kit's file scan fails on an absolute path that
  // contains non-ASCII characters ("No schema files found"), which is exactly what
  // a Windows profile such as C:\Users\<中文名>\... produces.
  schema: "./src/schema/index.ts",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
