# corpus-tools-call-colln

A Node.js script that exports a CALL PostgreSQL database and its local files into an RO-Crate in an OCFL repository, and generates an Excel workbook from the crate.

## What this project does

Each item record becomes a repository object, linked to its contributors, languages, places, licences, and files. The script writes the corpus to an OCFL repository, generates `ro-crate-metadata.xlsx` from its metadata, and audits its files into `missing-files.csv`.

## Requirements

- Node.js
- npm
- Access to a PostgreSQL database containing the CALL schema
- A template RO-Crate and the local item and cover image files

## Install

Install dependencies:

```bash
npm install
```

## Configuration

Create `.env` files containing the PostgreSQL connection string for each environment (eg: local, prod).

Examples:

```bash
# Local development
echo CALL_PG_URL="postgres://postgres:postgres@localhost:5432/postgres" > .env.dev

# Production
echo CALL_PG_URL="postgres://<username>:<password>@example.com:5432/dbname" > .env.prod
```

The default OCFL storage root is `ocfl-repo` in this project directory. Collector creates it when it does not exist. Override it with `CALL_OCFL_REPO_PATH` in the environment or `--repo-path` on the command line; the command-line option takes precedence. The chosen absolute path is printed on startup. An existing root must already be a valid OCFL repository: choose a new, nonexistent path or initialize the directory as an OCFL repository if you see `Invalid storage root`. The exporter does not delete or overwrite an invalid directory.

By default, the exporter searches `files/item_record_files` and `files/cover_images` relative to the working directory. Set `CALL_ITEM_RECORD_FILES_DIR` and `CALL_COVER_IMAGE_DIR` to use other paths. Each directory is searched recursively: `item_record_file_file_name` matches an item file and `cover_image_file_name` matches a cover image. Matching is exact and case-sensitive. Cover matches are included only when they are inside a directory named `original`, and each is linked to its item through both `hasPart` and `image`. All eligible matches are included, even when a name appears in multiple subdirectories. Missing matches are logged as errors and omitted; the export continues and is reported as incomplete. An unreadable source directory or another fatal error still stops the export. Symbolic links are not followed. Unreferenced files are not imported.

Each run writes a separate timestamped log in `logs` in the working directory; set `CALL_LOG_DIR` to choose another directory. The log path is printed at startup. It contains item progress, warnings, missing-file errors, and fatal errors. A completed export with missing files exits successfully but is incomplete; check the log before using it. The log can contain item IDs, filenames, and local paths, so store it appropriately.

For production, use the credentials from the application's Heroku Postgres database:

```text
Heroku Dashboard
└── Personal
    └── Datastores
        └── postgresql-regular-XXXXX (for your app)
            └── Credentials
                └── Database Credentials
```


## Usage

Run against the development database:

```bash
npm run dev -- --template /path/to/template --namespace COLLECTION_ID
```
or

Run against the production database:

```bash
npm run prod -- --template /path/to/template --namespace COLLECTION_ID
```

## Output

The script writes the corpus RO-Crate and referenced files to the configured OCFL repository. It also writes the following to `output` (override with `CALL_OUTPUT_DIR`):

```text
ro-crate-metadata.json
ro-crate-metadata.xlsx
missing-files.csv
missing-files.xlsx
```

### File audit

Every completed export reads back the published RO-Crate and checks all `item_record_files/` and `cover_images/` File entities and item links. It resolves files through the OCFL inventory and checks that their physical content exists as a regular file, including content retained in earlier OCFL versions. This is an existence check, not a checksum/fixity audit.

It also recursively compares **every regular source file** in `files/item_record_files` and `files/cover_images` (or their configured overrides) against the latest OCFL logical state. Relative paths must match exactly, not just filenames. This includes unreferenced files and all cover derivatives, not only `original` images. Files not imported by the exporter's intentional selection rules are therefore reported as missing from OCFL too; the audit does not change those import rules. Source symlinks are not followed. Each source directory's checked and missing counts are logged.

The crate preserves expected source filenames as `call:itemRecordFileName` and `call:coverImageFileName`. The audit also checks these against the configured source directories, using the same exact, case-sensitive matching and original-cover rules as the exporter. This includes files omitted from the export because no source match was found. Records without an expected filename are not treated as missing files.

To audit the latest stored crate without accessing PostgreSQL, publishing a new OCFL version, or rebuilding the workbook:

```bash
npm run audit:files
# Optional repository and collection overrides, as for an export:
npm run audit:files -- --repo-path /path/to/ocfl-repo --namespace COLLECTION_ID
```

The command respects `CALL_OCFL_REPO_PATH`, `CALL_ITEM_RECORD_FILES_DIR`, `CALL_COVER_IMAGE_DIR`, `CALL_OUTPUT_DIR`, and `CALL_LOG_DIR`. It does not create a repository if the configured repository path is missing.

`missing-files.csv` is replaced on each successful audit and always contains a header, even when nothing is missing. Its columns are `item_id` (database ID), `item_crate_id`, `item_name`, `file_type`, `filename`, `file_path` (OCFL logical path, blank for unlinked source references), and `reason`. Reasons are:

- `source_file_not_found`: no eligible source file matches the expected filename.
- `file_reference_not_found`: the source file exists, but the item has no corresponding file link.
- `exported_file_not_found`: a source file, crate file, or link has no OCFL inventory entry or its physical content is absent.
- `exported_path_not_file`: the exported path is not a regular file.
- `file_entity_not_found`: an item links to existing exported content without a corresponding File entity.

`missing-files.xlsx` contains the same columns in two sheets: **All missing** preserves every CSV row, while **Filtered missing** excludes `.DS_Store` filenames (case-insensitive) and includes cover images only when their path contains an `original` directory. Other item-record files remain included. Cover references without a known path are excluded from the filtered sheet because their folder cannot be verified; they remain in the full sheet and CSV. Both sheets retain their headers when empty. The workbook is regenerated alongside the unchanged CSV on every export or standalone audit.

Shared missing files have one row per affected item; duplicate `hasPart`/`image` links do not duplicate rows. Unlinked File entities and source files without crate links are also checked, with blank item columns. Source comparison findings already reported through crate links are not duplicated. For source comparisons, `file_path` is the expected OCFL logical path; prefix it with `files/` to locate the default input file.

The source-folder comparison works with older crates too, without a new export or database connection. Older crates do not preserve expected database filenames, so database references whose files are also absent from the source folders cannot be reconstructed. The audit logs a warning in this case; rerun the exporter to enable that additional check.

As with existing missing-source handling, findings are logged and do not cause a nonzero exit status. Fatal errors (such as unreadable source directories, invalid metadata, or permission failures) do. Check both the CSV and run log before using the export.
