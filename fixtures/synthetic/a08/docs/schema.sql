-- DataPilot A08 synthetic example, SQLite-compatible offline SQL.
-- A08 imports only the declared CSVs. This DDL documents the tables, not an instruction to run SQL on a business database.
-- The source lexical DECIMAL(12,2) amount is saved as TEXT here to avoid binary floating-point coercion; aggregation uses integer fen.
PRAGMA foreign_keys=ON;

-- Group 01
CREATE TABLE dim_g01 (
  category_id TEXT PRIMARY KEY NOT NULL CHECK(category_id IN ('C1','C2','C3','C4')),
  label TEXT NOT NULL CHECK(length(trim(label))>0)
) STRICT;
CREATE TABLE fact_g01 (
  fact_id TEXT PRIMARY KEY NOT NULL CHECK(fact_id GLOB 'F01-[0-9][0-9][0-9][0-9]'),
  category_id TEXT NOT NULL REFERENCES dim_g01(category_id),
  biz_day TEXT NOT NULL CHECK(date(biz_day) IS biz_day AND biz_day BETWEEN '2026-01-01' AND '2026-02-28'),
  amount TEXT NOT NULL CHECK(length(amount) BETWEEN 4 AND 7 AND amount GLOB '*.[0-9][0-9]'
    AND length(amount)-length(replace(amount,'.',''))=1 AND replace(amount,'.','') NOT GLOB '*[^0-9]*'
    AND substr(amount,1,1) BETWEEN '1' AND '9')
) STRICT;

-- Group 02
CREATE TABLE dim_g02 (
  category_id TEXT PRIMARY KEY NOT NULL CHECK(category_id IN ('C1','C2','C3','C4')),
  label TEXT NOT NULL CHECK(length(trim(label))>0)
) STRICT;
CREATE TABLE fact_g02 (
  fact_id TEXT PRIMARY KEY NOT NULL CHECK(fact_id GLOB 'F02-[0-9][0-9][0-9][0-9]'),
  category_id TEXT NOT NULL REFERENCES dim_g02(category_id),
  biz_day TEXT NOT NULL CHECK(date(biz_day) IS biz_day AND biz_day BETWEEN '2026-01-01' AND '2026-02-28'),
  amount TEXT NOT NULL CHECK(length(amount) BETWEEN 4 AND 7 AND amount GLOB '*.[0-9][0-9]'
    AND length(amount)-length(replace(amount,'.',''))=1 AND replace(amount,'.','') NOT GLOB '*[^0-9]*'
    AND substr(amount,1,1) BETWEEN '1' AND '9')
) STRICT;

-- Group 03
CREATE TABLE dim_g03 (
  category_id TEXT PRIMARY KEY NOT NULL CHECK(category_id IN ('C1','C2','C3','C4')),
  label TEXT NOT NULL CHECK(length(trim(label))>0)
) STRICT;
CREATE TABLE fact_g03 (
  fact_id TEXT PRIMARY KEY NOT NULL CHECK(fact_id GLOB 'F03-[0-9][0-9][0-9][0-9]'),
  category_id TEXT NOT NULL REFERENCES dim_g03(category_id),
  biz_day TEXT NOT NULL CHECK(date(biz_day) IS biz_day AND biz_day BETWEEN '2026-01-01' AND '2026-02-28'),
  amount TEXT NOT NULL CHECK(length(amount) BETWEEN 4 AND 7 AND amount GLOB '*.[0-9][0-9]'
    AND length(amount)-length(replace(amount,'.',''))=1 AND replace(amount,'.','') NOT GLOB '*[^0-9]*'
    AND substr(amount,1,1) BETWEEN '1' AND '9')
) STRICT;

-- Group 04
CREATE TABLE dim_g04 (
  category_id TEXT PRIMARY KEY NOT NULL CHECK(category_id IN ('C1','C2','C3','C4')),
  label TEXT NOT NULL CHECK(length(trim(label))>0)
) STRICT;
CREATE TABLE fact_g04 (
  fact_id TEXT PRIMARY KEY NOT NULL CHECK(fact_id GLOB 'F04-[0-9][0-9][0-9][0-9]'),
  category_id TEXT NOT NULL REFERENCES dim_g04(category_id),
  biz_day TEXT NOT NULL CHECK(date(biz_day) IS biz_day AND biz_day BETWEEN '2026-01-01' AND '2026-02-28'),
  amount TEXT NOT NULL CHECK(length(amount) BETWEEN 4 AND 7 AND amount GLOB '*.[0-9][0-9]'
    AND length(amount)-length(replace(amount,'.',''))=1 AND replace(amount,'.','') NOT GLOB '*[^0-9]*'
    AND substr(amount,1,1) BETWEEN '1' AND '9')
) STRICT;

-- Group 05
CREATE TABLE dim_g05 (
  category_id TEXT PRIMARY KEY NOT NULL CHECK(category_id IN ('C1','C2','C3','C4')),
  label TEXT NOT NULL CHECK(length(trim(label))>0)
) STRICT;
CREATE TABLE fact_g05 (
  fact_id TEXT PRIMARY KEY NOT NULL CHECK(fact_id GLOB 'F05-[0-9][0-9][0-9][0-9]'),
  category_id TEXT NOT NULL REFERENCES dim_g05(category_id),
  biz_day TEXT NOT NULL CHECK(date(biz_day) IS biz_day AND biz_day BETWEEN '2026-01-01' AND '2026-02-28'),
  amount TEXT NOT NULL CHECK(length(amount) BETWEEN 4 AND 7 AND amount GLOB '*.[0-9][0-9]'
    AND length(amount)-length(replace(amount,'.',''))=1 AND replace(amount,'.','') NOT GLOB '*[^0-9]*'
    AND substr(amount,1,1) BETWEEN '1' AND '9')
) STRICT;

-- Group 06
CREATE TABLE dim_g06 (
  category_id TEXT PRIMARY KEY NOT NULL CHECK(category_id IN ('C1','C2','C3','C4')),
  label TEXT NOT NULL CHECK(length(trim(label))>0)
) STRICT;
CREATE TABLE fact_g06 (
  fact_id TEXT PRIMARY KEY NOT NULL CHECK(fact_id GLOB 'F06-[0-9][0-9][0-9][0-9]'),
  category_id TEXT NOT NULL REFERENCES dim_g06(category_id),
  biz_day TEXT NOT NULL CHECK(date(biz_day) IS biz_day AND biz_day BETWEEN '2026-01-01' AND '2026-02-28'),
  amount TEXT NOT NULL CHECK(length(amount) BETWEEN 4 AND 7 AND amount GLOB '*.[0-9][0-9]'
    AND length(amount)-length(replace(amount,'.',''))=1 AND replace(amount,'.','') NOT GLOB '*[^0-9]*'
    AND substr(amount,1,1) BETWEEN '1' AND '9')
) STRICT;

