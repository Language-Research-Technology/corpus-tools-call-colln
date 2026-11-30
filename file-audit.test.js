import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import oni from 'oni-ocfl';
import XLSX from 'xlsx';
import { auditFiles, auditSourceFiles, writeMissingFilesReport, writeMissingFilesWorkbook } from './file-audit.js';
import { attachFiles, auditStoredFiles, populateCrate } from './index.js';

const logger = { info() {}, warn() {}, error() {} };
const itemPath = 'item_record_files/nested/book.txt';
const coverPath = 'cover_images/nested/original/cover.jpg';
const projectRoot = path.dirname(new URL(import.meta.url).pathname);

function item(id = 1, properties = {}) {
  return { '@id': `arcp://name,test/item/${id}`, '@type': ['RepositoryObject'], 'call:id': id, name: 'Title', ...properties };
}

function metadata(...entities) {
  return { '@graph': entities };
}

function storedFiles(files) {
  return {
    getFile({ logicalPath }) {
      if (!files.has(logicalPath)) return undefined;
      return { stat: async () => {
        const value = files.get(logicalPath);
        if (value instanceof Error) throw value;
        return { isFile: () => value === 'file' };
      } };
    }
  };
}

test('audits all file entities, shared links, and dangling links without duplicate image rows', async () => {
  const missingPath = 'item_record_files/missing.txt';
  const orphanPath = 'cover_images/original/orphan.jpg';
  const graph = metadata(
    item(1, { hasPart: [{ '@id': missingPath }, { '@id': coverPath }], image: { '@id': coverPath } }),
    item(2, { hasPart: { '@id': coverPath } }),
    { '@id': missingPath, '@type': 'File' },
    { '@id': orphanPath, '@type': ['File'] },
    { '@id': itemPath, '@type': 'File' },
    { '@id': 'https://example.org/external.pdf', '@type': 'File' }
  );
  const warnings = [];
  const errors = [];
  const rows = await auditFiles(graph, storedFiles(new Map([[itemPath, 'file']])), {}, {
    ...logger, warn: message => warnings.push(message), error: message => errors.push(message)
  });
  assert.equal(rows.length, 4);
  assert.equal(errors.length, 4);
  assert.equal(rows.filter(row => row.file_path === coverPath).length, 2);
  assert.deepEqual(rows.filter(row => row.file_path === coverPath).map(row => row.item_id), ['1', '2']);
  assert.equal(rows.find(row => row.file_path === orphanPath).item_id, '');
  assert.ok(rows.every(row => row.reason === 'exported_file_not_found'));
  assert.match(warnings[0], /no preserved source filenames/);
});

test('distinguishes absent physical content, non-files, and missing File entities', async () => {
  const absent = new Error('not on disk');
  absent.code = 'ENOENT';
  const rows = await auditFiles(metadata(
    item(1, { hasPart: [{ '@id': itemPath }, { '@id': coverPath }] }),
    { '@id': itemPath, '@type': 'File' },
    { '@id': 'item_record_files/directory', '@type': 'File' }
  ), storedFiles(new Map([
    [itemPath, absent], [coverPath, 'file'], ['item_record_files/directory', 'directory']
  ])), {}, logger);
  assert.deepEqual(new Set(rows.map(row => row.reason)), new Set([
    'exported_file_not_found', 'exported_path_not_file', 'file_entity_not_found'
  ]));
});

test('does not turn permission or storage failures into missing-file findings', async () => {
  const denied = new Error('permission denied');
  denied.code = 'EACCES';
  await assert.rejects(auditFiles(metadata({ '@id': itemPath, '@type': 'File' }),
    storedFiles(new Map([[itemPath, denied]])), {}, logger), /Cannot audit exported file.*permission denied/);
  await assert.rejects(auditFiles({}, storedFiles(new Map()), {}, logger), /@graph must be an array/);
});

test('checks omitted source references with exact matching and original-cover rules', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'call-audit-'));
  try {
    await mkdir(path.join(directory, 'thumbnail'));
    await writeFile(path.join(directory, 'thumbnail', 'cover.jpg'), 'thumbnail');
    await writeFile(path.join(directory, 'Book.txt'), 'different case');
    const rows = await auditFiles(metadata(item(1, {
      'call:itemRecordFileName': 'book.txt', 'call:coverImageFileName': ['cover.jpg']
    })), storedFiles(new Map()), { itemFiles: directory, coverImages: directory }, logger);
    assert.deepEqual(rows.map(row => [row.file_type, row.filename, row.reason]), [
      ['item_record_files', 'book.txt', 'source_file_not_found'],
      ['cover_images', 'cover.jpg', 'source_file_not_found']
    ]);
    assert.ok(rows.every(row => row.file_path === '' && row.item_id === '1'));
    await symlink(path.join(directory, 'Book.txt'), path.join(directory, 'link-only.txt'));
    const symlinkRows = await auditFiles(metadata(item(1, { 'call:itemRecordFileName': 'link-only.txt' })),
      storedFiles(new Map()), { itemFiles: directory }, logger);
    assert.equal(symlinkRows[0].reason, 'source_file_not_found');
    const unlinked = await auditFiles(metadata(item(1, { 'call:itemRecordFileName': 'Book.txt' })),
      storedFiles(new Map()), { itemFiles: directory }, logger);
    assert.equal(unlinked[0].reason, 'file_reference_not_found');
    await assert.rejects(auditFiles(metadata(item(1, { 'call:itemRecordFileName': '../bad.txt' })),
      storedFiles(new Map()), { itemFiles: directory }, logger), /invalid.*filename/);
    await assert.rejects(auditFiles(metadata(item(1, { 'call:itemRecordFileName': 'book.txt' })),
      storedFiles(new Map()), { itemFiles: path.join(directory, 'absent') }, logger), /Cannot audit source directory/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('writes escaped CSV with CRLF records and replaces stale findings with a header-only report', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'call-audit-csv-'));
  try {
    const report = path.join(directory, 'missing-files.csv');
    await writeMissingFilesReport(report, [{
      item_id: '1', item_crate_id: 'arcp://name,test/1', item_name: 'Title, "quoted"\nsecond line',
      file_type: 'item_record_files', filename: 'a,"b".txt', file_path: '', reason: 'source_file_not_found'
    }]);
    assert.equal(await readFile(report, 'utf8'),
      '"item_id","item_crate_id","item_name","file_type","filename","file_path","reason"\r\n' +
      '"1","arcp://name,test/1","Title, ""quoted""\nsecond line","item_record_files","a,""b"".txt","","source_file_not_found"\r\n');
    await writeMissingFilesReport(report, []);
    assert.equal((await readFile(report, 'utf8')).split('\r\n').length, 2);
    await assert.rejects(writeMissingFilesReport(directory, []), { code: 'EISDIR' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('writes all and filtered workbook sheets without changing the CSV records', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'call-audit-workbook-'));
  try {
    const record = (file_type, file_path, filename = path.posix.basename(file_path)) => ({
      item_id: '', item_crate_id: '', item_name: '=Literal title', file_type, filename,
      file_path, reason: 'exported_file_not_found'
    });
    const records = [
      record('item_record_files', 'item_record_files/.DS_Store'),
      record('cover_images', 'cover_images/original/.ds_store'),
      record('item_record_files', 'item_record_files/nested/book.txt'),
      record('cover_images', 'cover_images/1/original/cover.jpg'),
      record('cover_images', 'cover_images/1/thumb/cover.jpg'),
      record('cover_images', 'cover_images/1/not-original/cover.jpg'),
      record('cover_images', '', 'unresolved.jpg')
    ];
    const report = path.join(directory, 'missing-files.xlsx');
    assert.equal(await writeMissingFilesWorkbook(report, records), 2);
    const workbook = XLSX.read(await readFile(report), { type: 'buffer' });
    assert.deepEqual(workbook.SheetNames, ['All missing', 'Filtered missing']);
    assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets['All missing']), records);
    assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets['Filtered missing']), records.slice(2, 4));
    assert.equal(workbook.Sheets['Filtered missing'].C2.t, 's');
    assert.equal(records.length, 7);
    assert.equal(await writeMissingFilesWorkbook(report, []), 0);
    const empty = XLSX.read(await readFile(report), { type: 'buffer' });
    for (const sheet of Object.values(empty.Sheets)) {
      assert.equal(sheet['!ref'], 'A1:G1');
      assert.deepEqual(XLSX.utils.sheet_to_json(sheet), []);
    }
    await assert.rejects(writeMissingFilesWorkbook(directory, records), { code: 'EISDIR' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('compares every source path including unreferenced files and cover derivatives', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'call-source-compare-'));
  try {
    const itemFiles = path.join(directory, 'items');
    const coverImages = path.join(directory, 'covers');
    await mkdir(path.join(itemFiles, 'a'), { recursive: true });
    await mkdir(path.join(itemFiles, 'b'), { recursive: true });
    await mkdir(path.join(coverImages, 'thumbnail'), { recursive: true });
    await writeFile(path.join(itemFiles, 'a', 'same.txt'), 'one');
    await writeFile(path.join(itemFiles, 'b', 'same.txt'), 'two');
    await writeFile(path.join(coverImages, 'thumbnail', 'cover.jpg'), 'thumbnail');
    await symlink(path.join(itemFiles, 'a', 'same.txt'), path.join(itemFiles, 'link.txt'));
    const directories = { itemFiles, coverImages };
    const files = new Map([['item_record_files/a/same.txt', 'file']]);
    const rows = await auditSourceFiles(storedFiles(files), directories, logger);
    assert.deepEqual(rows.map(row => row.file_path), [
      'item_record_files/b/same.txt', 'cover_images/thumbnail/cover.jpg'
    ]);
    assert.ok(rows.every(row => row.reason === 'exported_file_not_found' && row.item_id === ''));
    const absent = new Error('missing physical content');
    absent.code = 'ENOENT';
    files.set('item_record_files/b/same.txt', absent);
    files.set('cover_images/thumbnail/cover.jpg', 'directory');
    const physicalRows = await auditSourceFiles(storedFiles(files), directories, logger);
    assert.deepEqual(physicalRows.map(row => row.reason), ['exported_file_not_found', 'exported_path_not_file']);
    files.set('item_record_files/b/same.txt', 'file');
    files.set('cover_images/thumbnail/cover.jpg', 'file');
    assert.deepEqual(await auditSourceFiles(storedFiles(files), directories, logger), []);
    await assert.rejects(auditSourceFiles(storedFiles(files), {
      ...directories, itemFiles: path.join(directory, 'absent')
    }, logger), /Cannot audit source directory/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('preserves expected filenames, reads published metadata, and checks prior-version OCFL content', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'call-audit-ocfl-'));
  try {
    oni.Collector.mainPackage = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
    const collector = new oni.Collector({ repoPath: path.join(directory, 'repo'), tempPath: directory });
    await collector.connect();
    const stored = collector.repo.object('arcp://name,test');
    const data = {
      items: [{
        id: 1, title: 'Title', language_series_number: '001', year_of_entry: '2020', accession_number: '02',
        item_record_file_file_name: 'book.txt', cover_image_file_name: 'missing.jpg'
      }],
      languages: [{ id: 1, language_series_number: '001', full_language_name: 'Language' }],
      contributors: [], contributorNames: [], languageNames: [], places: [], publishers: [],
      licences: [], contributorRoles: [], itemPlaces: [], keywords: [], subjects: [], sponsors: []
    };
    const corpus = collector.newObject(null);
    const items = populateCrate(corpus.crate, 'test', data, logger);
    const source = path.join(directory, 'source');
    await mkdir(source);
    await writeFile(path.join(source, 'book.txt'), 'text');
    const covers = path.join(directory, 'covers');
    await mkdir(covers);
    const directories = { itemFiles: source, coverImages: covers };
    await attachFiles(corpus, items, data.items, directories, logger);
    const crate = corpus.crate.toJSON();
    const exportedItem = crate['@graph'].find(entity => [].concat(entity['@type']).includes('RepositoryObject'));
    assert.equal(exportedItem['call:itemRecordFileName'], 'book.txt');
    assert.equal(exportedItem['call:coverImageFileName'], 'missing.jpg');
    assert.equal(exportedItem.name, 'Title');
    await stored.update(async transaction => {
      await transaction.write('ro-crate-metadata.json', JSON.stringify(crate));
      await transaction.write('item_record_files/book.txt', 'text');
    });
    await stored.update(async transaction => {
      crate['@graph'].push({ '@id': '#extra', '@type': 'Thing', name: 'New version' });
      await transaction.write('ro-crate-metadata.json', JSON.stringify(crate));
    });
    await stored.load();
    assert.equal(stored.inventory.head, 'v2');
    assert.match(stored.getFile({ logicalPath: 'item_record_files/book.txt' }).contentPath, /^v1\//);
    const outputDir = path.join(directory, 'output');
    assert.equal(await auditStoredFiles(stored, { outputDir, directories, logger }), 1);
    const report = await readFile(path.join(outputDir, 'missing-files.csv'), 'utf8');
    assert.match(report, /"cover_images","missing.jpg","","source_file_not_found"/);
    assert.ok(!report.includes('exported_file_not_found'));
    const cliOutput = path.join(directory, 'cli-output');
    const cli = spawnSync(process.execPath, [
      'index.js', 'audit', '--repo-path', collector.repoPath, '--namespace', 'test'
    ], {
      cwd: projectRoot,
      env: {
        ...process.env, CALL_PG_URL: '', CALL_OUTPUT_DIR: cliOutput,
        CALL_ITEM_RECORD_FILES_DIR: source, CALL_COVER_IMAGE_DIR: covers,
        CALL_LOG_DIR: path.join(directory, 'logs')
      },
      encoding: 'utf8'
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /Audited 1 exported file\(s\) and 2 source reference\(s\)/);
    assert.equal(await readFile(path.join(cliOutput, 'missing-files.csv'), 'utf8'), report);
    const auditWorkbook = XLSX.read(await readFile(path.join(cliOutput, 'missing-files.xlsx')), { type: 'buffer' });
    assert.equal(XLSX.utils.sheet_to_json(auditWorkbook.Sheets['All missing']).length, 1);
    assert.equal(XLSX.utils.sheet_to_json(auditWorkbook.Sheets['Filtered missing']).length, 0);
    await stored.load();
    assert.equal(stored.inventory.head, 'v2');
    const physical = stored.getFile({ logicalPath: 'item_record_files/book.txt' }).contentPath;
    await rm(path.join(stored.root, physical));
    assert.equal(await auditStoredFiles(stored, { outputDir, directories, logger }), 2);
    assert.match(await readFile(path.join(outputDir, 'missing-files.csv'), 'utf8'), /exported_file_not_found/);
    assert.equal(stored.inventory.head, 'v2');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('standalone audit fails explicitly without a database or creating a missing repository', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'call-audit-cli-'));
  try {
    const repoPath = path.join(directory, 'nonexistent-repo');
    const result = spawnSync(process.execPath, ['index.js', 'audit', '--repo-path', repoPath], {
      cwd: projectRoot,
      env: { ...process.env, CALL_PG_URL: '', CALL_LOG_DIR: path.join(directory, 'logs') },
      encoding: 'utf8'
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /File audit failed:.*ENOENT/);
    assert.ok(!result.stderr.includes('CALL_PG_URL is required'));
    await assert.rejects(stat(repoPath), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
