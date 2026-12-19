import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { activeFeature, featurePath, groups, helpHref, knowledgeQuery, knowledgeTab, knowledgeTabs,
  lightProject, navigation, navigationHref, professionalAliases, professionalProject } from '../src/lib/navigation';
import { featureName, terminology, type FeatureId } from '../src/lib/terminology';
import { isRc1DevelopmentCandidate } from '../src/pages/HomePage';

describe('RC1 阶段包显式保留开发候选提示', () => {
  it('承认基础 RC1 和阶段后缀；不把正式版或不同预发行冒充 RC1', () => {
    for (const tag of ['1.0.0-rc.1','1.0.0-rc.1.s2','1.0.0-rc.1.s4','1.0.0-rc.1.s12'])
      expect(isRc1DevelopmentCandidate(tag)).toBe(true);
    for (const tag of ['1.0.0','1.0.1-rc.1.s4','1.0.0-rc.10','1.0.0-rc.1.s4.other','1.0.0-rc.1.s'])
      expect(isRc1DevelopmentCandidate(tag)).toBe(false);
    expect(isRc1DevelopmentCandidate()).toBe(false);
  });
});

const ids = Object.keys(navigation) as FeatureId[];
const web = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

describe('U01 / S0 双模式：入口、来源和返回路径', () => {
  it('每个功能 ID 与路由、作用域、标题和帮助锚点一致', () => {
    const help = web('public/help.html');
    const app = web('src/App.tsx');
    const paths = new Set(Array.from(app.matchAll(/<Route path="([^"]+)"/g), match => match[1]));
    paths.delete('*');
    expect(Object.keys(terminology).sort()).toEqual(ids.slice().sort());
    const targets = new Set<string>();
    for (const id of ids) {
      const item = navigation[id];
      for (const mode of ['light','professional'] as const) expect(featureName(id, mode).length).toBeGreaterThan(0);
      expect(help).toContain('id="' + helpHref(id).split('#')[1] + '"');
      if (item.scope === 'project') expect(featurePath(id, null)).toBeNull();
      const url = new URL(featurePath(id, 'sample', 'table')!, 'http://127.0.0.1');
      expect(activeFeature(url.pathname, url.search)).toBe(id);
      if (!item.path.endsWith('.html')) targets.add((item.scope === 'project' ? '/projects/:projectId' : '') + item.path.split('?')[0]);
    }
    for (const [alias, id] of Object.entries(professionalAliases)) { expect(paths.has(alias)).toBe(true); expect(activeFeature(alias,'')).toBe(id); targets.add(alias); }
    expect(targets).toEqual(paths);
  });
  it('轻量和专业各自恰好一次列出全部项目入口，保留旧专业次序', () => {
    const light = [...lightProject, ...groups.tools.items, ...groups.manage.items];
    expect(light.slice().sort()).toEqual(professionalProject.slice().sort());
    expect(professionalProject).toEqual(['project','assets','quality','knowledge','sql','etl','metrics','analysis','workflows','training','settings','backups','activity']);
    expect(['home', ...groups.support.items, ...groups.examples.items, ...light, 'import', 'asset', 'quickCheck', 'tableCompare', 'monthlyAppend','statistics','statsSource'].sort()).toEqual(ids.slice().sort());
    expect(featurePath('quickCheck', 'x')).toBeNull();
    expect(featurePath('quickCheck', 'x', 'a/b')).toBe('/projects/x/assets/a%2Fb/check');
    expect(activeFeature('/projects/x/assets/a%2Fb/check/', '?versionId=v1')).toBe('quickCheck');
    expect(activeFeature('/projects/x/assets/a/check/sub', '')).toBeNull();
    expect(helpHref('quickCheck')).toBe('/help.html#quick-check');
    expect(featurePath('asset', 'x')).toBeNull();
    expect(featurePath('asset', 'x', 'a/b')).toBe('/projects/x/assets/a%2Fb');
  });
  it('统计、来源版本与资产页分别定位，没有资产标识不提供行回查入口',()=>{
    expect(featurePath('statistics','x')).toBe('/projects/x/assets/statistics');
    expect(activeFeature('/projects/x/assets/statistics','?asset=abc')).toBe('statistics');
    expect(activeFeature('/projects/x/assets/a/statistics-source','?evidenceVersion=v')).toBe('statsSource');
    expect(featurePath('statsSource','x')).toBeNull();
    expect(helpHref('statistics')).toBe('/help.html#summary-stats');
  });
  it('月份追加属于项目，独立于通用资产、只比差异与关联试算', () => {
    expect(featurePath('monthlyAppend')).toBeNull();
    expect(featurePath('monthlyAppend', 'p/1')).toBe('/projects/p%2F1/assets/merge');
    expect(activeFeature('/projects/p/assets/merge/', '')).toBe('monthlyAppend');
    expect(helpHref('monthlyAppend')).toBe('/help.html#monthly-append');
  });
  it('双表核对属于所选项目，优先于通用资产路由且有独立帮助', () => {
    expect(featurePath('tableCompare')).toBeNull();
    expect(featurePath('tableCompare', 'p/1')).toBe('/projects/p%2F1/assets/compare');
    expect(navigationHref('tableCompare', 'light', 'p')).toBe('/projects/p/assets/compare');
    expect(navigationHref('tableCompare', 'professional', 'p')).toBe('/projects/p/assets/compare');
    expect(activeFeature('/projects/p/assets/compare/', '?preview=yes')).toBe('tableCompare');
    expect(activeFeature('/projects/p/assets/compare-x', '')).toBe('asset');
    expect(activeFeature('/projects/p/assets/compare/other', '')).toBeNull();
    expect(activeFeature('/assets/compare', '')).toBeNull();
    expect(helpHref('tableCompare')).toBe('/help.html#table-compare');
  });
  it('轻量知识库的入口指向既有项目检索别名；旧裸链仍为字段字典', () => {
    const p='p';
    const light=navigationHref('knowledge','light',p);
    const pro=navigationHref('knowledge','professional',p);
    expect(light).toBe('/projects/p/knowledge?view=project-search');
    expect(pro).toBe('/projects/p/knowledge');
    expect(activeFeature('/projects/p/knowledge','?view=project-search')).toBe('knowledge');
    expect(navigationHref('knowledge','light',null)).toBeNull();
    ids.filter(id=>id!=='knowledge'&&id!=='asset').forEach(id=>{
      expect(navigationHref(id,'light',p)).toBe(navigationHref(id,'professional',p));
    });
  });
  it('指标与分析共用路由，不受参数顺序与末尾斜线影响', () => {
    expect(activeFeature('/projects/A/metrics/', '?scope=triple&view=analysis')).toBe('analysis');
    expect(activeFeature('/projects/B/metrics', '?view=unknown')).toBe('metrics');
    expect(activeFeature('/projects/C/metrics/nested', '?view=analysis')).toBeNull();
    expect(activeFeature('/systemX', '')).toBeNull();
  });
  it('六个知识标签可双向解析；保留旧字段默认值与无效链接回退', () => {
    expect(knowledgeTabs.map(x => x.view)).toEqual(['fields','relations','lineage','search','project-search','documents']);
    knowledgeTabs.forEach(({view}, i) => {
      expect(knowledgeTab(view)).toBe(i);
      expect(knowledgeTab(knowledgeQuery(i).view ?? null)).toBe(i);
    });
    expect(knowledgeQuery(0)).toEqual({});
    expect(knowledgeTab('not-a-view')).toBe(0);
    expect(knowledgeTab(null)).toBe(0);
  });
});
