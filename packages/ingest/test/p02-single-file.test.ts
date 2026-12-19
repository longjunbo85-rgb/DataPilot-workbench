import {describe,it,expect} from 'vitest';
import {rebuildGroup,suggestShardGroups,type ShardFileInput} from '../src/shards.js';
function f(name:string,id='a'):ShardFileInput{return {name,id,relativePath:name,sha256:id.repeat(64),sizeBytes:8,sheetName:null,header:['编号'],rowCount:1,sampleRows:[['001']]};}
describe('explicit whole file declaration',()=>{
  it.each(['名单.csv','报名表.xlsx'])('%s is unknown by default; declaring one makes it complete', name=>{ const files=[f(name)]; const g=suggestShardGroups(files)[0]!;expect(g.completeness).toBe('unknown');expect(suggestShardGroups(files,{declaredParts:1})[0]?.completeness).toBe('complete');const changed=rebuildGroup(g,files,{declaredParts:1});expect(changed.supported).toBe(true);expect(changed.missingParts).toEqual([]);});
  it.each(['people-part1of3.csv','people-part2.csv'])('%s cannot hide missing files',name=>{const files=[f(name)];expect(suggestShardGroups(files,{declaredParts:1})[0]?.supported).toBe(false);expect(rebuildGroup(suggestShardGroups(files)[0]!,files,{declaredParts:1}).supported).toBe(false);});
  it('a pair cannot pretend to be one',()=>{const files=[f('列-part1of2.csv'),f('列-part2of2.csv','b')];const g=suggestShardGroups(files)[0]!;expect(g.fileIds.length).toBe(2);expect(g.completeness).toBe('complete');expect(rebuildGroup(g,files,{declaredParts:1}).supported).toBe(false);});
});
