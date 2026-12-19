import AdmZip from 'adm-zip';
import {describe,it,expect} from 'vitest';
import {readXlsxSheet} from '../src/xlsx.js';

function probe(cell:string, styles?:string, column='', rowStyle='', end='') {
  const z=new AdmZip(), put=(f:string,s:string)=>z.addFile(f,Buffer.from(s));
  put('xl/workbook.xml','<workbook><sheet name="金额表" r:id="s"/></workbook>');
  put('xl/_rels/workbook.xml.rels','<Relationships><Relationship Id="s" Target="worksheets/sheet1.xml"/></Relationships>');
  if(styles!==undefined)put('xl/styles.xml',styles);
  put('xl/worksheets/sheet1.xml','<worksheet>'+column+'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>金额（元）</t></is></c></row><row r="2" '+rowStyle+'>'+cell+'</row></sheetData>'+end+'</worksheet>');
  return readXlsxSheet(z.toBuffer(),'金额表',new Set([0])).rows[1]!;
}
const styles=(xf:string,base='<xf numFmtId="0"/>')=>'<styleSheet><cellStyleXfs>'+base+'</cellStyleXfs><cellXfs>'+xf+'</cellXfs></styleSheet>';
describe('P04 numeric evidence never promotes cached formulas, date units or custom formatted amounts',()=>{
  it.each(['0','-12.30','10000000000000000.123456'])('preserves lexical digits of %s without Number conversion',v=>{
    const r=probe('<c r="A2"><v>'+v+'</v></c>');expect(r.literalDecimal?.[0]).toBe(true);expect(r.literalText?.[0]).toBe(false);expect(r.cells[0]).toBe(v);
  });
  it('accepts ordinary explicit numeric cell/known built-in style',()=>{
    expect(probe('<c r="A2" t="n" s="1"><v>20</v></c>',styles('<xf numFmtId="0" xfId="0"/><xf numFmtId="2" xfId="0"/>')).literalDecimal?.[0]).toBe(true);
  });
  it.each([
    ['formula','<c r="A2"><f>1+2</f><v>3</v></c>'],
    ['percent','<c r="A2" s="0"><v>0.4</v></c>',styles('<xf numFmtId="10"/>')],
    ['date','<c r="A2" s="0"><v>45670</v></c>',styles('<xf numFmtId="14"/>')],
    ['custom','<c r="A2" s="0"><v>10</v></c>',styles('<xf numFmtId="164"/>')],
    ['unresolved style','<c r="A2" s="8"><v>10</v></c>'],
    ['unresolved normal style','<c r="A2"><v>10</v></c>','<styleSheet/>'],
    ['inherited date style','<c r="A2" s="0"><v>10</v></c>',styles('<xf xfId="0" numFmtId="0"/>','<xf numFmtId="14"/>')],
    ['row style','<c r="A2"><v>10</v></c>',undefined,'','s="3" customFormat="1"'],
    ['column style','<c r="A2"><v>10</v></c>',undefined,'<cols><col min="1" max="4" style="2"/></cols>'],
    ['conditional format','<c r="A2"><v>10</v></c>',undefined,'','','<conditionalFormatting sqref="A2"/>'],
    ['scientific','<c r="A2"><v>2E9</v></c>'],['duplicate value','<c r="A2"><v>10</v><v>20</v></c>'],
    ['boolean','<c r="A2" t="b"><v>1</v></c>'],['leading-zero numeric ID','<c r="A2"><v>001</v></c>'],
    ['literal text remains text','<c r="A2" t="inlineStr"><is><t>30</t></is></c>'],
  ] as const)('does not certify %s',(...[_label,c,s,col,rs,tail])=>{expect(probe(c,s,col,rs,tail).literalDecimal?.[0]).toBe(false);});
});
