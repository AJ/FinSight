import * as XLSX from 'xlsx';

/** Real supported workbook bytes; the production decoder remains active. */
export function workbookFile(rows: Record<string, unknown>[], name = 'test.xlsx', sheets = 1, date1904?: boolean): File {
  const workbook = XLSX.utils.book_new();
  if (date1904 !== undefined) workbook.Workbook = { WBProps: { date1904 } };
  for (let index = 0; index < sheets; index++) XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Sheet' + (index + 1));
  const bytes = XLSX.write(workbook, { type: 'array', bookType: name.endsWith('.xls') ? 'biff8' : 'xlsx' });
  return new File([bytes], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
