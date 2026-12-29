import { jsPDF } from 'jspdf';
import * as XLSX from 'xlsx';
import fs from 'node:fs';
import path from 'node:path';
const target = path.resolve('tests/fixtures');
const backupRoot = path.resolve('Temp/source-backups', new Date().toISOString().replace(/[:.]/g, '-'));
function writeFixture(name, bytes) {
  const file = path.join(target, name);
  if (fs.existsSync(file)) {
    const backup = path.join(backupRoot, 'tests/fixtures', name + '.bak');
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    if (!fs.readFileSync(file).equals(fs.readFileSync(backup))) throw new Error('Backup mismatch: ' + name);
  }
  fs.writeFileSync(file, bytes);
}
function bank(name, encrypted = false) {
  const pdf = new jsPDF(encrypted ? { encryption: { userPassword: 'a17-secret', ownerPassword: 'a17-owner', userPermissions: ['print'] } } : {});
  pdf.setFontSize(10);
  pdf.text('Example Bank Statement', 15, 15);
  pdf.text('Statement date: 31 October 2025', 15, 22);
  pdf.text('Opening balance: 1,000.00   Closing balance: 1,170.00', 15, 29);
  for (const [label, x] of [['Date',15], ['Description',45], ['Debit',130], ['Credit',150], ['Balance',175]]) pdf.text(label, x, 40);
  const rows = [ ['03/10/2025','RIVER CAFE MORNING ORDER','10.00','','990.00'],
    ['04/10/2025','SALARY CREDIT ACME','','200.00','1,190.00'],
    ['05/10/2025','MARKET PURCHASE','20.00','','1,170.00'] ];
  rows.forEach((row, index) => {
    const y = 50 + index * 10;
    pdf.text(row[0],15,y); pdf.text(row[1],45,y);
    pdf.text(row[2],139,y,{align:'right'}); pdf.text(row[3],159,y,{align:'right'}); pdf.text(row[4],189,y,{align:'right'});
  });
  pdf.text('WRAPPED-REF-0525',45,75);
  writeFixture(name, Buffer.from(pdf.output('arraybuffer')));
}
bank('import-bank-statement.pdf'); bank('password-protected-bank-statement.pdf', true);
writeFixture('merchant-rule-training.csv','Date,Description,Debit,Credit\n2025-10-03,EXAMPLE SHOP,100,\n');
writeFixture('merchant-rule-live-classification.csv','Date,Description,Debit,Credit\n2025-10-03,EXAMPLE SHOP,100,\n2025-10-04,RIVER CAFE,200,\n');
for (const count of [0, 1]) writeFixture(count === 0 ? 'statement-with-no-recoverable-rows.csv' : 'statement-with-one-recovered-row.csv',
  'Date,Description,Debit,Credit\n' + (count ? '2025-10-03,RECOVERED PURCHASE,10,\n' : '') + '2025-10-06,BROKEN AMOUNT,100oops,\n');
const contradiction = new jsPDF(); contradiction.setFontSize(10);
['Example Bank Statement', 'Statement date: 31 October 2025', 'Opening balance: 100.00 Closing balance: 90.00',
  '03/10/2025 RIVER CAFE 10.00 DR'].forEach((line, index) => contradiction.text(line, 15, 20 + index * 15));
writeFixture('debit-marker-statement.pdf', Buffer.from(contradiction.output('arraybuffer')));
for (const type of ['xls','xlsx']) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ['Date','Description','Debit','Credit'], ['2025-10-03','RIVER CAFE',10,''], ['2025-10-04','SALARY CREDIT','',200],
  ]),'Transactions');
  writeFixture('import-bank-statement.'+type, XLSX.write(workbook,{type:'buffer',bookType:type==='xls'?'biff8':'xlsx'}));
  XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([['Ignored data'],['must not be silently dropped']]),'Second');
  writeFixture('multiple-transaction-sheets.'+type, XLSX.write(workbook,{type:'buffer',bookType:type==='xls'?'biff8':'xlsx'}));
}
console.log('Created synthetic statement import PDF, encrypted PDF, CSV and genuine Excel fixtures.');
