// Make the database store decimals exactly as entered (1.4 stays 1.4).
//
// The models declare quantity / price / amount / salary columns as DECIMAL,
// but sync() is off, so the live tables can still be INT — and MySQL rounds a
// value written to an INT column (1.4 -> 1, 1.6 -> 2). This script compares
// every DECIMAL attribute in the models with the real column and widens each
// whole-number column (INT family, or DECIMAL with scale 0) to the model type,
// keeping its NULL / DEFAULT / COMMENT. INT -> DECIMAL(15,2) loses no data.
//
//   node scripts/migrateDecimalColumns.js           # dry run: list changes only
//   node scripts/migrateDecimalColumns.js --apply   # run the ALTER TABLEs
//
// Before applying, the current column definitions are saved to
// scripts/backups/decimal_columns_before_<timestamp>.json.

const fs = require("fs");
const path = require("path");
const { DataTypes } = require("sequelize");
const db = require("../db/db");

// Define the same models models/index.js defines, WITHOUT requiring it:
// models/index.js runs sync() and the startup ensure*/backfill routines on load.
const indexSource = fs.readFileSync(path.join(__dirname, "../models/index.js"), "utf8");
const modelFiles = [
  ...new Set(
    [...indexSource.matchAll(/require\(\s*["'](\.\.\/app\/modules\/[^"']+\.model)["']\s*\)/g)].map(
      (match) => match[1],
    ),
  ),
];
for (const file of modelFiles) {
  const factory = require(path.join(__dirname, "../models", file));
  if (typeof factory === "function") factory(db.sequelize, DataTypes);
}

const shouldApply = process.argv.includes("--apply");
const INT_TYPES = new Set(["tinyint", "smallint", "mediumint", "int", "integer", "bigint"]);

const q = (name) => `\`${String(name).replace(/`/g, "``")}\``;

const defaultSql = (column) => {
  const value = column.COLUMN_DEFAULT;
  if (value === null || value === undefined) {
    return column.IS_NULLABLE === "YES" ? " DEFAULT NULL" : "";
  }
  if (String(value).toUpperCase() === "NULL") return " DEFAULT NULL";
  const number = Number(String(value).replace(/^'|'$/g, ""));
  return Number.isFinite(number) ? ` DEFAULT ${number}` : "";
};

const columnSql = (column, targetType) =>
  `MODIFY COLUMN ${q(column.COLUMN_NAME)} ${targetType}` +
  `${column.IS_NULLABLE === "YES" ? " NULL" : " NOT NULL"}` +
  defaultSql(column) +
  (column.COLUMN_COMMENT ? ` COMMENT ${db.sequelize.escape(column.COLUMN_COMMENT)}` : "");

const collectPlan = async () => {
  const [columns] = await db.sequelize.query(
    `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, NUMERIC_SCALE,
            IS_NULLABLE, COLUMN_DEFAULT, COLUMN_COMMENT
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()`,
  );
  const byKey = new Map(
    columns.map((column) => [`${column.TABLE_NAME}.${column.COLUMN_NAME}`.toLowerCase(), column]),
  );

  const plan = new Map(); // table -> [{ column, targetType }]
  const seen = new Set();
  for (const model of Object.values(db.sequelize.models)) {
    const table = model.getTableName();
    const tableName = typeof table === "string" ? table : table.tableName;
    for (const [attr, def] of Object.entries(model.rawAttributes)) {
      if (def.type?.key !== "DECIMAL") continue;
      const field = def.field || attr;
      const key = `${tableName}.${field}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const column = byKey.get(key);
      if (!column) continue; // table/column not created in this database
      const dataType = String(column.DATA_TYPE).toLowerCase();
      const wholeNumber =
        INT_TYPES.has(dataType) || (dataType === "decimal" && Number(column.NUMERIC_SCALE) === 0);
      if (!wholeNumber) continue;

      const targetType = def.type.toSql();
      if (!plan.has(column.TABLE_NAME)) plan.set(column.TABLE_NAME, []);
      plan.get(column.TABLE_NAME).push({ column, targetType });
    }
  }
  return plan;
};

// DECIMAL(p,s) holds at most p-s integer digits; refuse to shrink a big value.
const assertValuesFit = async (table, changes) => {
  for (const { column, targetType } of changes) {
    const match = /DECIMAL\((\d+),\s*(\d+)\)/i.exec(targetType);
    if (!match) continue;
    const limit = 10 ** (Number(match[1]) - Number(match[2]));
    const [[row]] = await db.sequelize.query(
      `SELECT MAX(ABS(${q(column.COLUMN_NAME)})) AS max_abs FROM ${q(table)}`,
    );
    if (Number(row?.max_abs || 0) >= limit) {
      throw new Error(
        `${table}.${column.COLUMN_NAME} has a value ${row.max_abs} that does not fit ${targetType}`,
      );
    }
  }
};

const run = async () => {
  const plan = await collectPlan();
  const total = [...plan.values()].reduce((sum, list) => sum + list.length, 0);

  if (!total) {
    console.log("✅ Nothing to change: every decimal column already stores decimals.");
    return;
  }

  const statements = [];
  for (const [table, changes] of plan) {
    statements.push({
      table,
      changes,
      sql: `ALTER TABLE ${q(table)}\n  ${changes.map((c) => columnSql(c.column, c.targetType)).join(",\n  ")}`,
    });
  }

  console.log(`${total} column(s) in ${statements.length} table(s) store whole numbers only:\n`);
  statements.forEach(({ table, changes }) => {
    console.log(`  ${table}`);
    changes.forEach(({ column, targetType }) =>
      console.log(`    - ${column.COLUMN_NAME}: ${column.COLUMN_TYPE} -> ${targetType}`),
    );
  });

  if (!shouldApply) {
    console.log("\nDry run only. Re-run with --apply to change the database.");
    return;
  }

  const backupDir = path.join(__dirname, "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, `decimal_columns_before_${Date.now()}.json`);
  fs.writeFileSync(
    backupFile,
    JSON.stringify(
      statements.flatMap(({ changes }) => changes.map(({ column }) => column)),
      null,
      2,
    ),
  );
  console.log(`\nColumn definitions saved to ${backupFile}`);

  for (const { table, changes, sql } of statements) {
    await assertValuesFit(table, changes);
    await db.sequelize.query(sql);
    console.log(`✅ ${table} (${changes.length} column(s))`);
  }
  console.log(`\nDone: ${total} column(s) now keep decimals.`);
};

run()
  .catch((error) => {
    console.error("❌ Migration failed:", error.message);
    process.exitCode = 1;
  })
  .finally(() => db.sequelize.close().then(() => process.exit()));
