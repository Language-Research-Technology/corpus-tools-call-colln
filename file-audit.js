import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import XLSX from 'xlsx';

const reportColumns = ['item_id', 'item_crate_id', 'item_name', 'file_type', 'filename', 'file_path', 'reason'];

export const fileTypes = [
  { column: 'item_record_file_file_name', sourceProperty: 'call:itemRecordFileName', directoryKey: 'itemFiles', prefix: 'item_record_files', properties: ['hasPart'] },
  { column: 'cover_image_file_name', sourceProperty: 'call:coverImageFileName', directoryKey: 'coverImages', prefix: 'cover_images', properties: ['hasPart', 'image'], originalsOnly: true }
];

export async function indexFiles(directory) {
  const index = new Map();
  async function visit(relativeDirectory) {
    const entries = await readdir(path.join(directory, relativeDirectory), { withFileTypes: true });
    for (const entry of entries) {
      const relativePath = path.join(relativeDirectory, entry.name);
      if (entry.isDirectory()) await visit(relativePath);
      else if (entry.isFile()) {
        const matches = index.get(entry.name) || [];
        matches.push(relativePath);
        index.set(entry.name, matches);
      }
    }
  }
  await visit('');
  return index;
}

export function matchingFiles(index, name, originalsOnly) {
  return (index.get(name) || []).filter(relativePath =>
    !originalsOnly || path.dirname(relativePath).split(path.sep).includes('original'));
}

function values(value) {
  return value == null ? [] : [].concat(value);
}

function typeForPath(id) {
  return typeof id === 'string' && fileTypes.find(type => id.startsWith(`${type.prefix}/`));
}

async function exportedFileProblem(stored, id) {
  const file = stored.getFile({ logicalPath: id });
  if (!file) return 'exported_file_not_found';
  try {
    if (!(await file.stat()).isFile()) return 'exported_path_not_file';
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
      throw new Error(`Cannot audit exported file ${id}: ${error.message}`, { cause: error });
    }
    return 'exported_file_not_found';
  }
}

export async function auditSourceFiles(stored, directories, logger = console) {
  const missing = [];
  for (const type of fileTypes) {
    const directory = directories[type.directoryKey];
    let index;
    try {
      index = await indexFiles(directory);
    } catch (error) {
      throw new Error(`Cannot audit source directory ${directory}: ${error.message}`, { cause: error });
    }
    let count = 0;
    const start = missing.length;
    for (const [filename, paths] of index) {
      for (const relativePath of paths.sort()) {
        count++;
        const logicalPath = [type.prefix, ...relativePath.split(path.sep)].join('/');
        const reason = await exportedFileProblem(stored, logicalPath);
        if (reason) {
          missing.push({
            item_id: '', item_crate_id: '', item_name: '', file_type: type.prefix,
            filename, file_path: logicalPath, reason
          });
          logger.error(`Source comparison: ${reason}: ${path.join(directory, relativePath)} -> ${logicalPath}`);
        }
      }
    }
    (logger.info || logger.log)(`Compared ${count} source file(s) in ${directory} against OCFL: ${missing.length - start} missing or non-file destination(s).`);
  }
  return missing;
}

export async function auditFiles(metadata, stored, directories, logger = console) {
  if (!Array.isArray(metadata['@graph'])) throw new Error('Cannot audit RO-Crate: @graph must be an array');
  const graph = metadata['@graph'];
  const entities = new Map(graph.map(entity => [entity['@id'], entity]));
  const items = graph.filter(entity => values(entity['@type']).includes('RepositoryObject'));
  const files = new Map();
  const missing = [];
  const addMissing = (item, type, filename, filePath, reason) => {
    missing.push({
      item_id: values(item?.['call:id']).join('; '),
      item_crate_id: item?.['@id'] || '',
      item_name: values(item?.name).join('; '),
      file_type: type.prefix,
      filename,
      file_path: filePath,
      reason
    });
  };
  const addFile = (id, item) => {
    const type = typeForPath(id);
    if (!type) return;
    if (!files.has(id)) files.set(id, { type, owners: new Set() });
    if (item) files.get(id).owners.add(item);
  };
  for (const entity of graph) {
    if (values(entity['@type']).includes('File')) addFile(entity['@id']);
  }
  for (const item of items) {
    for (const property of ['hasPart', 'image']) {
      for (const reference of values(item[property])) addFile(reference['@id'], item);
    }
  }
  let sourceReferences = 0;
  for (const type of fileTypes) {
    const referenced = items.filter(item => values(item[type.sourceProperty]).length);
    if (!referenced.length) continue;
    const directory = directories[type.directoryKey];
    let index;
    try {
      index = await indexFiles(directory);
    } catch (error) {
      throw new Error(`Cannot audit source directory ${directory}: ${error.message}`, { cause: error });
    }
    for (const item of referenced) {
      for (const name of values(item[type.sourceProperty])) {
        sourceReferences++;
        if (typeof name !== 'string' || path.basename(name) !== name || name === '.' || name === '..') {
          throw new Error(`Item ${item['@id']}: invalid ${type.sourceProperty} filename: ${name}`);
        }
        if (!matchingFiles(index, name, type.originalsOnly).length) {
          addMissing(item, type, name, '', 'source_file_not_found');
        } else {
          const linked = type.properties.some(property => values(item[property]).some(reference =>
            typeForPath(reference['@id']) === type && path.posix.basename(reference['@id']) === name));
          if (!linked) addMissing(item, type, name, '', 'file_reference_not_found');
        }
      }
    }
  }
  if (items.length && !sourceReferences) {
    logger.warn('This RO-Crate has no preserved source filenames. Missing database filename references cannot be checked; the source-folder comparison still checks every existing source file.');
  }
  for (const [id, { type, owners }] of files) {
    let reason = await exportedFileProblem(stored, id);
    if (!reason && !values(entities.get(id)?.['@type']).includes('File')) reason = 'file_entity_not_found';
    if (reason) {
      for (const item of owners.size ? owners : [null]) {
        addMissing(item, type, path.posix.basename(id), id, reason);
      }
    }
  }
  for (const row of missing) {
    logger.error(`File audit: ${row.reason}: ${row.file_path || row.filename}${row.item_id ? ` (item ${row.item_id})` : ''}`);
  }
  (logger.info || logger.log)(`Audited ${files.size} exported file(s) and ${sourceReferences} source reference(s).`);
  return missing;
}

export async function writeMissingFilesReport(reportPath, missing) {
  const quote = value => `"${String(value).replaceAll('"', '""')}"`;
  const rows = [reportColumns, ...missing.map(row => reportColumns.map(column => row[column]))];
  await writeFile(reportPath, `${rows.map(row => row.map(quote).join(',')).join('\r\n')}\r\n`);
}

export async function writeMissingFilesWorkbook(reportPath, missing) {
  const filtered = missing.filter(row =>
    row.filename.toLowerCase() !== '.ds_store' &&
    (row.file_type !== 'cover_images' || path.posix.dirname(row.file_path).split('/').includes('original')));
  const workbook = XLSX.utils.book_new();
  for (const [name, records] of [['All missing', missing], ['Filtered missing', filtered]]) {
    const rows = [reportColumns, ...records.map(row => reportColumns.map(column => row[column]))];
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name);
  }
  await writeFile(reportPath, XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  return filtered.length;
}
