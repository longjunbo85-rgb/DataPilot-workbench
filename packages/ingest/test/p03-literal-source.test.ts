import {describe,expect,it} from 'vitest';
import AdmZip from 'adm-zip';
import {readXlsxSheet} from '../src/xlsx.js';

function sheet(data:string){
  const z=new AdmZip();
  z.addFile('xl/workbook.xml',Buffer.from('<workbook><sheets><sheet name="S" r:id="s"/></sheets></workbook>'));
  z.addFile('xl/_rels/workbook.xml.rels',Buffer.from('<Relationships><Relationship Id="s" Target="worksheets/sheet1.xml"/></Relationships>'));
  z.addFile('xl/sharedStrings.xml',Buffer.from('<sst><si><t>001</t></si></sst>'));
  z.addFile('xl/worksheets/sheet1.xml',Buffer.from('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c></row>'+data+'</sheetData></worksheet>'));
  return z.toBuffer();
}
const one=new Set([0]);
describe('P03 obtains literal XLSX evidence only on explicit inspection',()=>{
  it('leaves the old plain-row API unchanged; distinguishes shared lexical 001 from a number',()=>{
    const b=sheet('<row r="2"><c r="A2" t="s"><v>0</v></c></row><row r="3"><c r="A3"><v>001</v></c></row>');
    const old=readXlsxSheet(b,'S'),selected=readXlsxSheet(b,'S',one);
    expect(old.rows.slice(1)).toEqual([{rowNumber:2,cells:['001']},{rowNumber:3,cells:['001']}]);
    expect(selected.rows.map(r=>r.literalText?.[0])).toEqual([true,true,false]);
  });
  it('retains literal equals-sign text; does not mistake a cached formula, boolean, date, or error for text',()=>{
    const cells=['<c r="A2" t="inlineStr"><is><t>=ABC</t></is></c>','<c r="A3" t="str"><f>1</f><v>1</v></c>','<c r="A4" t="b"><v>1</v></c>','<c r="A5" t="d"><v>2026-01-01</v></c>','<c r="A6" t="e"><v>#N/A</v></c>'];
    const data=readXlsxSheet(sheet(cells.map((c,i)=>'<row r="'+(i+2)+'">'+c+'</row>').join('')),'S',one);
    expect(data.rows[1]?.cells[0]).toBe('=ABC');expect(data.rows.slice(1).map(r=>r.literalText?.[0])).toEqual([true,false,false,false,false]);
  });
  it('retains evidence of unresolved shared index and empty-cache formula instead of silently skipping an empty record',()=>{
    const b=sheet('<row r="2"><c r="A2" t="s"><v>9</v></c></row><row r="3"><c r="A3"><f>0</f></c></row>');
    expect(readXlsxSheet(b,'S',one).rows.slice(1).map(r=>r.literalText?.[0])).toEqual([false,false]);
  });
  it('preserves missing cells and never interprets unselected nontext cells as matches',()=>{
    const b=sheet('<row r="2"><c r="B2"><v>99</v></c></row>');
    const row=readXlsxSheet(b,'S',one).rows[1]!;
    expect(row.cells[0]??'').toBe('');expect(row.literalText).toEqual({});
  });
  it('rejects conflicting physical references',()=>{
    const b=sheet('<row r="2"><c r="A7" t="inlineStr"><is><t>a</t></is></c></row>');
    expect(()=>readXlsxSheet(b,'S',one)).toThrow();
  });
  it('checks the exact nonempty row limit without making a prefix look complete',()=>{
    const b=sheet('<row r="2"><c r="A2" t="s"><v>0</v></c></row><row r="3"><c r="A3" t="s"><v>0</v></c></row>');
    expect(readXlsxSheet(b,'S',one,2).truncated).toBe(false);
    expect(readXlsxSheet(b,'S',one,1).truncated).toBe(true);
  });
});
