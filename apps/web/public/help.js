'use strict';
const search=document.querySelector('#q'),clear=document.querySelector('#clear-search'),links=[...document.querySelectorAll('nav a')];
function filter(){
 const q=search.value.trim().toLowerCase();let count=0;
 for(const link of links){const section=document.querySelector(link.hash);const match=(section.textContent+' '+link.textContent).toLowerCase().includes(q);section.hidden=link.hidden=!match;if(match)count++;
  if(link.hash===(location.hash||'#start'))link.setAttribute('aria-current','location');else link.removeAttribute('aria-current');}
 clear.disabled=!search.value;document.querySelector('#status').textContent=q?(count?'找到 '+count+' 个章节，清空搜索可查看全部。':'没有找到相关章节。清空搜索，或试试「回款」「项目」「启动」。'):'';
}
function reset(){search.value='';filter()}
search.addEventListener('input',filter);
search.addEventListener('keydown',e=>{if(e.key==='Escape'&&search.value){e.preventDefault();reset()}});
clear.addEventListener('click',()=>{reset();search.focus()});
document.addEventListener('click',e=>{if(e.target.closest('a[href^="#"]'))reset()});
window.addEventListener('hashchange',reset);document.querySelector('#print').addEventListener('click',()=>window.print());filter();
