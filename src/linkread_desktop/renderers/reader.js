// Article interactions from LjyYano/html-library, pages/charlie-munger-etf-trap/index.html.
(()=>{'use strict';
const $=(q,r=document)=>r.querySelector(q), $$=(q,r=document)=>Array.from(r.querySelectorAll(q));
const labels=JSON.parse($('#linkread-reader-labels')?.textContent||'{}');
const t=(label,values={})=>(Object.prototype.hasOwnProperty.call(labels,label)?labels[label]:label).replace(/\{(\w+)\}/g,(_,key)=>values[key]??`{${key}}`);
const isAllowedHostOrigin=origin=>origin==='null'||origin==='tauri://localhost'||origin==='http://tauri.localhost'||origin==='https://tauri.localhost'||/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin);
const isReaderProtocol=()=>location.protocol==='linkread-reader:'||location.origin==='http://linkread-reader.localhost';
const isDesktopEmbedded=()=>window.parent!==window&&(window.__linkreadDesktop===true||isReaderProtocol());
const tabNames=$$('.tab:not([hidden])').map(b=>b.dataset.tab);
const tabList=$('.tabs-scroll'),tabStrip=$('.reader-tab-strip');
const tabsLeft=$('#reader-tabs-left'),tabsRight=$('#reader-tabs-right');
const root=document.documentElement,languageToggle=$('#reader-language-toggle');
let activeTab=$('.tab.active')?.dataset.tab||'transcript', readingPosition=null,navigationVersion=0;
let dismissSelection=()=>false,closeUserHighlightPopover=()=>false;
function revealSelectedTab(){
  const selected=$('.tab.active',tabList);
  if(!selected)return;
  const tab=selected.getBoundingClientRect(),list=tabList.getBoundingClientRect();
  if(tab.left<list.left)tabList.scrollLeft+=tab.left-list.left;
  else if(tab.right>list.right)tabList.scrollLeft+=tab.right-list.right;
}
function updateTabArrowAvailability(){
  tabsLeft.disabled=tabList.scrollLeft<=1;
  tabsRight.disabled=tabList.scrollLeft+tabList.clientWidth>=tabList.scrollWidth-1;
}
function fitTabs(){
  // The strip includes both arrows, so its width is the space the tabs would have without them.
  const available=tabStrip.clientWidth;
  tabList.classList.remove('is-compact');
  if(tabList.scrollWidth>available+1)tabList.classList.add('is-compact');
  const overflow=tabList.scrollWidth>available+1;
  tabsLeft.hidden=tabsRight.hidden=!overflow;
  revealSelectedTab();
  updateTabArrowAvailability();
}
if(tabStrip&&tabList&&tabsLeft&&tabsRight){
  tabList.addEventListener('scroll',updateTabArrowAvailability,{passive:true});
  tabsLeft.addEventListener('click',()=>tabList.scrollBy({left:-tabList.clientWidth*.75,behavior:smooth()}));
  tabsRight.addEventListener('click',()=>tabList.scrollBy({left:tabList.clientWidth*.75,behavior:smooth()}));
  window.addEventListener('resize',fitTabs);
  document.fonts?.ready.then(fitTabs);
  fitTabs();
}
function showTab(name,changeHash=true,restorePosition=true){navigationVersion++;dismissSelection();closeUserHighlightPopover();if(!tabNames.includes(name))name='transcript';readingPosition?.beforeTab();activeTab=name;$$('.tab').forEach(b=>{const v=b.dataset.tab===name;b.classList.toggle('active',v);b.setAttribute('aria-selected',String(v));b.tabIndex=v?0:-1});$$('.panel').forEach(p=>{const v=p.dataset.panel===name;p.classList.toggle('active',v);p.hidden=!v});if(languageToggle)languageToggle.hidden=name!=='transcript';syncContents();fitTabs();if(changeHash){if(readingPosition)readingPosition.updateHash(name);else history.replaceState(null,'','#'+name)}readingPosition?.afterTab(name,restorePosition);}
function applyHash(initial=false){
  const hash=location.hash.slice(1);
  if(initial&&(!hash||readingPosition?.ownHash(hash)))return false;
  const cue=/^cue-([0-9]+)$/.exec(hash);
  const target=/^(?:chapter|para)-[0-9]+(?:-[0-9]+)?$/.test(hash)?document.getElementById(hash):
    cue?$$('.reading-paragraph').find(p=>Number(p.dataset.cueStart)<=Number(cue[1])&&Number(p.dataset.cueEnd)>=Number(cue[1])):null;
  readingPosition?.navigation();
  if(target){
    showTab('transcript',false,false);
    const version=navigationVersion;
    requestAnimationFrame(()=>{if(version===navigationVersion)target.scrollIntoView({behavior:'instant',block:'start'})});
  }else{
    showTab(hash==='anki'?'highlights':hash,false,false);
    window.scrollTo({top:0,behavior:'instant'});
  }
  return true;
}
$$('.tab').forEach(button=>{
  button.addEventListener('click',()=>showTab(button.dataset.tab));
  button.addEventListener('keydown',event=>{
    const index=tabNames.indexOf(button.dataset.tab);
    const next=event.key==='ArrowRight'?(index+1)%tabNames.length:event.key==='ArrowLeft'?(index+tabNames.length-1)%tabNames.length:event.key==='Home'?0:event.key==='End'?tabNames.length-1:-1;
    if(next<0)return;
    event.preventDefault();showTab(tabNames[next]);
    const target=$(`[data-tab="${tabNames[next]}"]`);target.focus({preventScroll:true});
  });
});
window.addEventListener('hashchange',()=>applyHash());
function toast(t){const e=$('#toast');e.textContent=t;e.style.display='block';clearTimeout(toast.timer);toast.timer=setTimeout(()=>e.style.display='none',2200)}
const smooth=()=>matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth';
let flashedParagraph=null,flashTimer;
function flashCitation(target){
  clearTimeout(flashTimer);
  flashedParagraph?.classList.remove('reader-citation-flash');
  // A repeated jump to the same paragraph restarts the pulse.
  void target.offsetWidth;
  target.classList.add('reader-citation-flash');
  flashedParagraph=target;
  flashTimer=setTimeout(()=>{
    target.classList.remove('reader-citation-flash');
    flashedParagraph=null;
  },1500);
}
function sourceTarget(target,flash=false){
  if(!target||!$('#panel-transcript').contains(target))return false;
  readingPosition?.navigation();showTab('transcript',true,false);
  if(contentsPanel&&!contentsPanel.hidden)closePopover(contentsToggle,contentsPanel);
  target.tabIndex=-1;target.classList.add('reader-source-target');
  const version=navigationVersion;
  requestAnimationFrame(()=>{
    if(version!==navigationVersion)return;
    target.focus({preventScroll:true});
    const inset=($('.tabs')?.getBoundingClientRect().height||0)+12;
    window.scrollTo({top:Math.max(0,window.scrollY+target.getBoundingClientRect().top-inset),behavior:smooth()});
    if(flash)flashCitation(target);
  });
  return true;
}
function goSection(id){return typeof id==='string'&&sourceTarget(document.getElementById(id))}
const isCue=cue=>Number.isSafeInteger(cue)&&cue>=0;
function cueParagraph(cue){
  return isCue(cue)?$$('.reading-paragraph[data-cue-start][data-cue-end]').find(
    paragraph=>Number(paragraph.dataset.cueStart)<=cue&&Number(paragraph.dataset.cueEnd)>=cue):null;
}
function goCue(cue){return sourceTarget(cueParagraph(cue),true)}
document.addEventListener('click',event=>{
  if(event.defaultPrevented||!(event.target instanceof Element))return;
  const timestamp=event.target.closest('.para-time[data-video-jump]');
  if(timestamp&&isDesktopEmbedded()){
    event.preventDefault();window.parent.postMessage({linkReadVideo:timestamp.dataset.videoJump},'*');return;
  }
  if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
  const action=event.target.closest('[data-go-section],[data-go-cue],[data-source-cue],a[href^="#chapter-"],a[href^="#cue-"]');
  if(!action)return;
  const hash=action.getAttribute('href')||'',cue=action.dataset.sourceCue??action.dataset.goCue??/^#cue-([0-9]+)$/.exec(hash)?.[1];
  const changed=cue!==undefined?goCue(Number(cue)):goSection(action.dataset.goSection||hash.slice(1));
  if(changed)event.preventDefault();
});
const validTheme=value=>value==='light'||value==='sepia'||value==='dark';
function currentTheme(){const current=document.documentElement.dataset.theme;return validTheme(current)?current:'light'}
function syncThemeButtons(){const active=currentTheme();$$('button[data-theme-choice]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.themeChoice===active)))}
function setReaderTheme(next){
  if(!validTheme(next))return;
  document.documentElement.dataset.theme=next;
  syncThemeButtons();
  if(isDesktopEmbedded()){
    window.parent.postMessage({linkReadTheme:next,linkReadReadingUpdate:{theme:next}},'*');
    return;
  }
  try{localStorage.setItem('yano-library-theme',next)}catch(e){}
}
window.linkreadSyncThemeButtons=syncThemeButtons;
if(!isDesktopEmbedded()){
  try{const t=localStorage.getItem('yano-library-theme');if(validTheme(t))document.documentElement.dataset.theme=t}catch(e){}
}
syncThemeButtons();
$$('.theme-btn').forEach(b=>b.addEventListener('click',()=>setReaderTheme(currentTheme()==='dark'?'light':'dark')));
$$('button[data-theme-choice]').forEach(b=>b.addEventListener('click',()=>setReaderTheme(b.dataset.themeChoice)));
const inp=$('#text-search'),searchBar=$('#reader-search'),searchToggle=$('#reader-search-toggle');
let hits=[],hit=-1,hitsCapped=false,lastQuery='',searchTimer=0,searchVersion=0,composing=false;
const MAX_SEARCH_HITS=1500;
const contentsTool=$('.reader-toc'), contentsToggle=$('#reader-toc-toggle'), contentsPanel=$('#reader-toc');
const tabs=$('.tabs');
let contentsLeaveTimer=0;
const popovers=[['#reader-appearance-toggle','#reader-appearance'],['#reader-export-toggle','#reader-export']];
if(contentsTool)popovers.push(['#reader-toc-toggle','#reader-toc']);
const copyMenus=$$('[data-copy-options]').map(button=>[button,document.getElementById(button.getAttribute('aria-controls'))]).filter(([,panel])=>panel);
function fitPopover(panel){
  panel.removeAttribute('data-side');panel.style.maxHeight='';panel.style.top='';
  const anchor=panel.parentElement.getBoundingClientRect();
  const toolbar=panel.matches('.reader-tool > .reader-popover');
  const searchOffset=toolbar&&!searchBar.hidden?Math.max(0,Math.ceil(tabs.getBoundingClientRect().bottom-anchor.bottom)):0;
  const gap=panel===contentsPanel?(searchOffset?6:0):toolbar?9:7;
  const below=window.innerHeight-anchor.bottom-searchOffset-gap-20;
  const above=anchor.top-(panel===contentsPanel?0:7)-20;
  const upward=panel.offsetHeight>below&&above>below;
  if(upward)panel.dataset.side='above';
  else if(searchOffset)panel.style.top=`calc(100% + ${searchOffset+gap}px)`;
  panel.style.maxHeight=`${Math.max(0,upward?above:below)}px`;
}
function fitToolbarPopovers(){
  for(const [,selector]of popovers){const panel=$(selector);if(!panel.hidden)fitPopover(panel)}
}
function closePopover(button,panel,focus=false){
  if(panel===contentsPanel)clearTimeout(contentsLeaveTimer);
  if(panel.hidden)return;
  panel.hidden=true;
  button.setAttribute('aria-expanded','false');
  if(focus)button.focus({preventScroll:true});
}
function closePopovers(focus=false){
  for(const [button,panel]of popovers)closePopover($(button),$(panel),focus);
  for(const [button,panel]of copyMenus)closePopover(button,panel,focus);
}
function openPopover(button,panel,focus){
  closePopovers();
  panel.hidden=false;
  button.setAttribute('aria-expanded','true');
  fitPopover(panel);
  if(panel===contentsPanel){
    const chapters=$$('[data-go-section]',panel);
    const line=tabs.getBoundingClientRect().bottom+16;
    const current=chapters.filter(chapter=>document.getElementById(chapter.dataset.goSection)?.getBoundingClientRect().top<=line).pop()??chapters[0];
    for(const chapter of chapters){
      if(chapter===current)chapter.setAttribute('aria-current','location');
      else chapter.removeAttribute('aria-current');
    }
    if(focus)current?.focus({preventScroll:true});
  }else if(focus)panel.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
}
function syncContents(){
  if(!contentsTool)return;
  if(activeTab!=='transcript')closePopover(contentsToggle,contentsPanel);
  contentsTool.hidden=activeTab!=='transcript';
}
for(const [triggerId,panelId]of popovers){
  const button=$(triggerId),panel=$(panelId);
  button.addEventListener('click',()=>{
    if(panel.hidden)openPopover(button,panel,true);
    else closePopover(button,panel,true);
  });
}
contentsTool?.addEventListener('pointerenter',event=>{
  if(event.pointerType!=='mouse')return;
  clearTimeout(contentsLeaveTimer);
  if(contentsPanel.hidden)openPopover(contentsToggle,contentsPanel,false);
});
contentsTool?.addEventListener('pointerleave',event=>{
  if(event.pointerType!=='mouse'||contentsPanel.contains(document.activeElement))return;
  if(searchBar.hidden)closePopover(contentsToggle,contentsPanel);
  else contentsLeaveTimer=setTimeout(()=>closePopover(contentsToggle,contentsPanel),160);
});
for(const [button,panel]of copyMenus){
  button.addEventListener('click',()=>{
    const opening=panel.hidden;closePopovers();panel.hidden=!opening;button.setAttribute('aria-expanded',String(opening));
    if(opening){fitPopover(panel);panel.querySelector('button')?.focus({preventScroll:true})}
  });
  button.closest('.anki-card').addEventListener('toggle',event=>{if(!event.target.open){panel.hidden=true;button.setAttribute('aria-expanded','false')}});
}
window.addEventListener('resize',()=>{
  fitToolbarPopovers();
  for(const [,panel]of copyMenus)if(!panel.hidden)fitPopover(panel);
});
document.addEventListener('pointerdown',event=>{if(event.target instanceof Element&&!event.target.closest('.reader-tool,.quote-copy-control'))closePopovers()});
document.addEventListener('focusin',event=>{if(event.target instanceof Element&&!event.target.closest('.reader-tool,.quote-copy-control'))closePopovers()});
function clearHighlights(){
  const parents=new Set();
  $$('.reader-search-hit').forEach(mark=>{parents.add(mark.parentNode);mark.replaceWith(document.createTextNode(mark.textContent))});
  parents.forEach(parent=>parent?.normalize());
  hits=[];hit=-1;hitsCapped=false;
}
function hiddenReadingSelector(){
  if(root.dataset.langView==='translated')return '.reading-original';
  if(root.dataset.langView==='original')return '.reading-translation';
  return '';
}
// Group real text nodes by their block boundary. Inline emphasis and links may
// split a match; nested publisher blocks must never produce duplicate results.
function searchBlocks(){
  const blocks=[],hidden=hiddenReadingSelector();
  // Search can navigate to an inactive tab. Only the hidden language within
  // that tab is excluded, and each language gets its own search block.
  for(const element of $$('.reading-paragraph:not(.is-translated-block),.reading-translation,.reading-original,.transcript-section h2,.transcript-section h3')){
    if(hidden&&element.matches(hidden))continue;
    const nodes=[],walker=document.createTreeWalker(element,NodeFilter.SHOW_TEXT);
    while(walker.nextNode())if(!walker.currentNode.parentElement.closest('.para-time'))nodes.push(walker.currentNode);
    blocks.push({nodes,panel:'transcript'});
  }
  for(const root of $$('.shownotes-copy')){
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    let previous=null,group=null;
    while(walker.nextNode()){
      const node=walker.currentNode;
      const block=node.parentElement.closest('p,div,li,h2,h3,h4,h5,h6,pre,blockquote')||root;
      if(block!==previous){group={nodes:[],panel:'shownotes'};blocks.push(group);previous=block}
      group.nodes.push(node);
    }
  }
  return blocks;
}
function highlight(query){
  const pattern=new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu'),groups=[];
  let remaining=MAX_SEARCH_HITS;
  for(const block of searchBlocks()){
    if(remaining<=0){hitsCapped=true;break}
    const text=block.nodes.map(node=>node.nodeValue).join('');
    let matches=Array.from(text.matchAll(pattern),item=>({start:item.index,end:item.index+item[0].length,marks:[],panel:block.panel}));
    if(!matches.length)continue;
    if(matches.length>remaining){matches=matches.slice(0,remaining);hitsCapped=true;}
    remaining-=matches.length;
    let offset=0,index=0;
    for(const node of block.nodes){
      const text=node.nodeValue,next=offset+text.length,fragment=document.createDocumentFragment();
      let cursor=0;
      while(index<matches.length&&matches[index].start<next){
        const match=matches[index],start=Math.max(0,match.start-offset),end=Math.min(text.length,match.end-offset);
        if(start<end){
          fragment.append(text.slice(cursor,start));
          const mark=document.createElement('mark');mark.className='reader-search-hit';mark.textContent=text.slice(start,end);
          fragment.append(mark);match.marks.push(mark);cursor=end;
        }
        if(match.end>next)break;
        index++;
      }
      if(cursor){fragment.append(text.slice(cursor));node.replaceWith(fragment)}
      offset=next;
    }
    groups.push(...matches.filter(match=>match.marks.length));
  }
  return groups;
}
function paintSearch(){
  const current=hits[hit];
  $('#match-count').textContent=!lastQuery?'':!hits.length?t('No matches'):t(hitsCapped?'{current} of {total}+ · {section}':'{current} of {total} · {section}',{
    current:hit+1,total:hits.length,section:t(current?.panel==='shownotes'?'Shownotes':'Transcript')
  });
  $('#search-prev').disabled=$('#search-next').disabled=hits.length===0;
}
function selectHit(index){
  if(!hits.length)return;
  hits[hit]?.marks.forEach(mark=>mark.classList.remove('current-hit'));
  hit=(index+hits.length)%hits.length;
  const current=hits[hit],version=++searchVersion;
  current.marks.forEach(mark=>mark.classList.add('current-hit'));paintSearch();
  readingPosition?.navigation();
  if(activeTab!==current.panel)showTab(current.panel,true,false);
  const navigation=navigationVersion;
  requestAnimationFrame(()=>{if(version===searchVersion&&navigation===navigationVersion)current.marks[0]?.scrollIntoView({behavior:smooth(),block:'center'})});
}
function search(jump=true){
  clearTimeout(searchTimer);searchVersion++;clearHighlights();lastQuery=inp.value.trim();
  hits=lastQuery?highlight(lastQuery):[];
  hit=hits.length?Math.max(0,hits.findIndex(match=>match.panel===activeTab)):-1;
  if(jump&&hits.length)selectHit(hit);
  else{
    hits[hit]?.marks.forEach(mark=>mark.classList.add('current-hit'));
    paintSearch();
  }
}
if(root.dataset.hasTranslation==='true'&&languageToggle){
  const key='linkread-lang-view-v1';
  const choices=$$('button[data-lang-choice]'),modes=choices.map(button=>button.value);
  function applyLanguageView(mode){
    root.dataset.langView=mode;
    const choice=choices.find(button=>button.value===mode),label=choice.textContent;
    choices.forEach(button=>button.setAttribute('aria-pressed',String(button===choice)));
    $('span',languageToggle).textContent=label;
    languageToggle.setAttribute('aria-label',`${t('Display language')} · ${label}`);
    fitTabs();
  }
  function changeLanguageView(mode){
    if(mode===root.dataset.langView)return;
    const restore=activeTab==='transcript'?readingPosition?.preserveLayout():null;
    dismissSelection();
    closeUserHighlightPopover();
    applyLanguageView(mode);
    if(!searchBar.hidden)search(false);
    restore?.();
    try{localStorage.setItem(key,mode)}catch{}
  }
  try{
    const saved=localStorage.getItem(key);
    if(modes.includes(saved))applyLanguageView(saved);
  }catch{}
  choices.forEach(button=>button.addEventListener('click',()=>changeLanguageView(button.value)));
  languageToggle.addEventListener('click',()=>changeLanguageView(modes[(modes.indexOf(root.dataset.langView)+1)%modes.length]));
}
function step(n){if(inp.value.trim()!==lastQuery){search();return}if(hits.length)selectHit(hit+n)}
function openSearch(query){
  closePopovers();
  const restore=readingPosition?.preserveLayout();searchBar.hidden=false;searchToggle.setAttribute('aria-expanded','true');restore?.();
  if(typeof query==='string'){inp.value=query;search()}
  else if(inp.value.trim()!==lastQuery)search();
  inp.focus({preventScroll:true});inp.select();
}
function closeSearch(){
  clearTimeout(searchTimer);searchVersion++;
  const restore=readingPosition?.preserveLayout();searchBar.hidden=true;searchToggle.setAttribute('aria-expanded','false');
  clearHighlights();inp.value='';lastQuery='';paintSearch();restore?.();fitToolbarPopovers();searchToggle.focus({preventScroll:true});
}
searchToggle.addEventListener('click',()=>searchBar.hidden?openSearch():closeSearch());
function scheduleSearch(){clearTimeout(searchTimer);if(!composing)searchTimer=setTimeout(()=>search(),220)}
inp.addEventListener('compositionstart',()=>{composing=true;clearTimeout(searchTimer)});
inp.addEventListener('compositionend',()=>{composing=false;scheduleSearch()});
inp.addEventListener('input',event=>{if(!event.isComposing)scheduleSearch()});
inp.addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing){event.preventDefault();step(event.shiftKey?-1:1)}});
$('#search-prev').addEventListener('click',()=>step(-1));$('#search-next').addEventListener('click',()=>step(1));$('#search-close').addEventListener('click',closeSearch);
$('.concept-index')?.addEventListener('click',event=>{
  if(!(event.target instanceof Element)||event.defaultPrevented)return;
  const button=event.target.closest('button');
  if(!button)return;
  const action=button.hasAttribute('data-ask-concept')?$('.concept-term-action',button.parentElement):button;
  const {conceptTerm:term,conceptExplanation:explanation} = action?.dataset || {};
  if(!term)return;
  if(isDesktopEmbedded()){
    window.parent.postMessage({linkReadAskConcept:{term,explanation:explanation||null}},'*');
  }else{
    openSearch(term);
    if(!hits.length)toast(t('No matches in Transcript or Shownotes'));
  }
});
let selectionEnabled=false;
function enableSelectionPill(){
  if(selectionEnabled||!isDesktopEmbedded()||
    (isReaderProtocol()&&location.pathname.startsWith('/preview/')))return;
  selectionEnabled=true;
  const pill=document.createElement('div');
  pill.className='reader-selection-pill';
  pill.setAttribute('role','group');
  pill.setAttribute('aria-label',t('Ask about selected text'));
  pill.hidden=true;
  document.body.append(pill);

  const selectable='.article-body,.summary-lead,.summary-line,.concept-explanation,.anki-front,.anki-back,.shownotes-copy';
  const element=node=>node instanceof Element?node:node?.parentElement;
  let selectionContext=null,highlightSelection=null,dismissedRange=null,pointerDown=false;
  const currentRange=()=>{
    const selection=window.getSelection();
    return selection?.rangeCount===1&&!selection.isCollapsed?selection.getRangeAt(0):null;
  };
  function hidePill(){
    const visible=!pill.hidden;
    pill.hidden=true;
    selectionContext=null;
    highlightSelection=null;
    return visible;
  }
  dismissSelection=()=>{
    dismissedRange=currentRange()?.cloneRange()||null;
    return hidePill();
  };
  function updatePill(){
    const range=currentRange();
    if(!range){dismissedRange=null;hidePill();return}
    if(pointerDown||document.fullscreenElement||document.body.classList.contains('mindmap-fullscreen-open'))return;
    if(dismissedRange&&range.compareBoundaryPoints(Range.START_TO_START,dismissedRange)===0&&
      range.compareBoundaryPoints(Range.END_TO_END,dismissedRange)===0)return;
    const start=element(range.startContainer),end=element(range.endContainer);
    const region=start?.closest(selectable);
    if(!region||!region.closest('.panel.active')||end?.closest(selectable)!==region){hidePill();return}
    let selectedText=range.toString();
    let highlightText=null;
    if(region.matches('.article-body')){
      const hidden=hiddenReadingSelector(),omit=hidden?`.para-time,${hidden}`:'.para-time';
      if(start.closest(omit)?.contains(end)){hidePill();return}
      const contents=range.cloneContents();
      $$(omit,contents).forEach(element=>element.remove());
      $$('br',contents).forEach(br=>br.replaceWith(' '));
      selectedText=contents.textContent;
      const firstLanguage=start.closest('.reading-original,.reading-translation');
      const lastLanguage=end.closest('.reading-original,.reading-translation');
      if(firstLanguage?.className===lastLanguage?.className){
        const ignored=firstLanguage?.matches('.reading-original')?'.reading-translation':'.reading-original';
        $$(`h2,h3,${ignored}`,contents).forEach(element=>element.remove());
        highlightText=contents.textContent.trim();
      }
    }
    const text=selectedText.trim().slice(0,1000).replace(/[\uD800-\uDBFF]$/,'').trimEnd();
    const bounds=range.getBoundingClientRect(),width=document.documentElement.clientWidth,height=window.innerHeight;
    if(!text||bounds.bottom<=0||bounds.top>=height||bounds.width===0){hidePill();return}
    const first=start.closest('.reading-paragraph[data-cue-start][data-cue-end]');
    const last=end.closest('.reading-paragraph[data-cue-start][data-cue-end]');
    const startCue=Number(first?.dataset.cueStart),endCue=Number(last?.dataset.cueEnd);
    const grounded=isCue(startCue)&&isCue(endCue)&&startCue<=endCue;
    selectionContext={text,startCue:grounded?startCue:null,endCue:grounded?endCue:null,
      timeLabel:grounded?first.dataset.cueTime||null:null};
    highlightSelection=grounded&&highlightText?{
      quote:highlightText,startCue,endCue,tooLong:highlightText.length>4000||[...highlightText].length>2000
    }:null;
    $$('[data-add-highlight]',pill).forEach(button=>{button.hidden=!highlightSelection});
    pill.hidden=false;
    const x=(bounds.left+bounds.right-pill.offsetWidth)/2;
    const above=bounds.top-pill.offsetHeight-8;
    const y=above>=8?above:bounds.bottom+8;
    pill.style.left=Math.max(8,Math.min(x,width-pill.offsetWidth-8))+'px';
    pill.style.top=Math.max(8,Math.min(y,height-pill.offsetHeight-8))+'px';
  }

  for(const [mode,label] of [['draft','Ask AI'],['explain','Explain']]){
    const button=document.createElement('button');
    button.type='button';
    button.textContent=t(label);
    button.addEventListener('click',()=>{
      if(!selectionContext)return;
      window.parent.postMessage({linkReadAskSelection:{...selectionContext,mode}},'*');
      window.getSelection()?.removeAllRanges();
      dismissSelection();
    });
    pill.append(button);
  }
  for(const [label,openNote] of [['Highlight',false],['Note',true]]){
    const button=document.createElement('button');
    button.type='button';
    button.dataset.addHighlight='';
    button.textContent=t(label);
    button.addEventListener('click',()=>{
      if(!highlightSelection)return;
      const {quote,startCue,endCue,tooLong}=highlightSelection;
      if(tooLong){toast(t('Select up to 2000 characters to highlight.'));return}
      window.parent.postMessage({linkReadAddHighlight:{quote,startCue,endCue,openNote}},'*');
      window.getSelection()?.removeAllRanges();
      dismissSelection();
    });
    pill.append(button);
  }
  document.addEventListener('selectionchange',updatePill);
  document.addEventListener('pointerdown',event=>{
    if(pill.contains(event.target)){event.preventDefault();return}
    pointerDown=true;
    dismissSelection();
  });
  window.addEventListener('pointerup',()=>{pointerDown=false;updatePill()});
  window.addEventListener('pointercancel',()=>{pointerDown=false;dismissSelection()});
  window.addEventListener('scroll',dismissSelection,{capture:true,passive:true});
  window.addEventListener('resize',dismissSelection);
}
// An online cover can be unavailable offline, or a saved one can be damaged: either way
// the header goes back to its text-only layout. Its reserved box stays invisible until
// the image has arrived, and a stalled request is given up rather than waited on.
$$('.article-cover').forEach(cover=>{
  const drop=()=>{cover.closest('.hero')?.classList.remove('has-cover');cover.remove()};
  const loaded=()=>cover.classList.add('is-loaded');
  cover.addEventListener('load',loaded);
  cover.addEventListener('error',drop);
  if(cover.complete)cover.naturalWidth?loaded():drop();
  else setTimeout(()=>{if(!cover.classList.contains('is-loaded'))drop()},8000);
});
function closeReaderLayer(){
  // Fullscreen is above the reader toolbar, even when search remains open behind it.
  if(window.linkreadCloseMindmapLayer?.())return true;
  if(closeUserHighlightPopover(true))return true;
  if(popovers.some(([,panel])=>!$(panel).hidden)||copyMenus.some(([,panel])=>!panel.hidden)){closePopovers(true);return true}
  if(!searchBar.hidden){closeSearch();return true}
  return dismissSelection();
}
// Native toolbar focus does not change which layer is visually on top.
window.linkreadCloseReaderLayer=closeReaderLayer;
document.addEventListener('keydown',e=>{
  if(e.defaultPrevented||e.isComposing||e.keyCode===229)return;
  if(e.key==='Escape'){
    if(e.repeat){e.preventDefault();return}
    if(closeReaderLayer()){e.preventDefault();e.stopImmediatePropagation()}
    return;
  }
  if(e.key.toLowerCase()!=='f'||!(e.metaKey||e.ctrlKey)||e.altKey||document.fullscreenElement||document.body.classList.contains('mindmap-fullscreen-open'))return;
  if(!e.shiftKey){e.preventDefault();openSearch()}
  else if(isDesktopEmbedded()){
    e.preventDefault();
    if(!e.repeat)window.parent.postMessage({linkReadShortcut:'focus-mode'},'*');
  }
});
async function copyRich(str,plain){const rich='<div style="font-family:Arial,PingFang SC,sans-serif;font-size:15px;line-height:1.9">'+str+'</div>';if(navigator.clipboard&&window.ClipboardItem&&window.isSecureContext){try{await navigator.clipboard.write([new ClipboardItem({'text/html':new Blob([rich],{type:'text/html'}),'text/plain':new Blob([plain],{type:'text/plain'})})]);return 'rich text'}catch(e){}}
 const div=document.createElement('div');div.contentEditable='true';div.style.cssText='position:fixed;left:-10000px;top:0;opacity:0';div.innerHTML=rich;document.body.append(div);const r=document.createRange();r.selectNodeContents(div);const sel=window.getSelection();sel.removeAllRanges();sel.addRange(r);let ok=false;try{ok=document.execCommand('copy')}catch(e){}sel.removeAllRanges();div.remove();if(ok)return 'rich text';if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(plain);return 'plain text'}throw new Error('clipboard unavailable')}
$$('[data-copy-side]').forEach(button=>button.addEventListener('click',async()=>{
  const card=button.closest('.anki-card'),withSource=button.dataset.copySide==='source',isFront=button.dataset.copySide!=='back';
  const content=$(isFront?'.anki-front':'.anki-back',card).cloneNode(true);
  const stamp=$('.quote-time',card).textContent;
  $$('.red',content).forEach(phrase=>{phrase.style.color='#d44b40';phrase.style.fontWeight='700'});
  let rich=content.innerHTML,plain=content.textContent;
  if(withSource){
    const source=document.createElement('p'),identity=[card.dataset.copyTitle,card.dataset.copyAuthor].filter(Boolean).join(' · ');
    source.append(identity,document.createElement('br'),`${t('Time')}: ${stamp}`);
    plain+=`\n\n${identity}\n${t('Time')}: ${stamp}`;
    // This URL is generated by the renderer from the validated source identity.
    // Local files deliberately have no URL; Apple episode URLs do not invent a seek parameter.
    if(card.dataset.copySource){
      const link=document.createElement('a');link.href=card.dataset.copySource;link.textContent=card.dataset.copySourceLabel;
      source.append(document.createElement('br'),link);plain+=`\n${card.dataset.copySource}`;
    }
    rich+=source.outerHTML;closePopovers(true);
  }else if(!isFront){
    const time=document.createElement('p');time.textContent=`${t('Time')}: ${stamp}`;rich+=time.outerHTML;plain+=`\n${time.textContent}`;
  }
  try{await copyRich(rich,plain);toast(t('Copied'))}
  catch(e){toast(t('Could not copy. Check clipboard permissions.'))}
}));
function setupUserHighlights(){
  const colors=['amber','blue','green','rose'];
  const personal=$('#my-highlights'),cards=$('.user-hl-cards',personal),ai=$('#ai-highlights');
  const tab=$('#tab-highlights,[data-pending-tab="highlights"]'),template=$('#user-hl-card-template');
  const popover=$('.user-hl-popover'),note=$('textarea',popover),swatches=$$('.user-hl-colors button',popover);
  const save=$('[data-hl-save]',popover),remove=$('[data-hl-remove]',popover),ask=$('[data-hl-ask]',popover);
  let highlights=JSON.parse($('#linkread-user-highlights').textContent);
  let editing=null,pendingEdit=null,anchor=null,color='amber',request=0;
  const get=id=>highlights.find(item=>item.id===id);
  const marks=id=>$$('.article-body .user-hl').filter(mark=>mark.dataset.hlId===id);
  const visibleMark=id=>marks(id).find(mark=>mark.getClientRects().length);
  const card=id=>$$('[data-hl-card]',cards).find(element=>element.dataset.hlCard===id);
  const focusTarget=id=>visibleMark(id)||card(id)?.querySelector('[data-hl-edit]')||(!tab.hidden?tab:null);
  const editable=()=>isDesktopEmbedded()&&!(isReaderProtocol()&&location.pathname.startsWith('/preview/'));
  function reflectColor(){
    swatches.forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.hlColor===color)));
  }
  function positionEditor(){
    if(!anchor?.isConnected||popover.hidden)return;
    const box=anchor.getBoundingClientRect(),width=document.documentElement.clientWidth,height=window.innerHeight;
    const top=box.bottom+8+popover.offsetHeight<=height-8?box.bottom+8:box.top-popover.offsetHeight-8;
    popover.style.left=Math.max(8,Math.min(box.left,width-popover.offsetWidth-8))+'px';
    popover.style.top=Math.max(8,Math.min(top,height-popover.offsetHeight-8))+'px';
  }
  closeUserHighlightPopover=(focus=false)=>{
    if(popover.hidden)return false;
    const target=anchor?.isConnected?anchor:focusTarget(editing);
    popover.hidden=true;
    editing=null;
    anchor=null;
    if(focus)target?.focus({preventScroll:true});
    return true;
  };
  function openEditor(id,target){
    const item=get(id);
    if(!item||!target)return;
    closePopovers();
    dismissSelection();
    editing=id;
    anchor=target;
    note.value=item.note;
    color=item.color;
    reflectColor();
    save.disabled=remove.disabled=Boolean(pendingEdit);
    popover.hidden=false;
    positionEditor();
    note.focus({preventScroll:true});
  }
  function saveEdit(action,id){
    if(pendingEdit)return;
    pendingEdit={id,requestId:++request};
    save.disabled=remove.disabled=true;
    const detail={highlightId:id,requestId:request};
    window.parent.postMessage(action==='update'?
      {linkReadUpdateHighlight:{...detail,note:note.value,color}}:{linkReadDeleteHighlight:detail},'*');
  }
  save.addEventListener('click',()=>{if(editing)saveEdit('update',editing)});
  remove.addEventListener('click',()=>{if(editing)saveEdit('delete',editing)});
  ask.addEventListener('click',()=>{
    const item=get(editing);
    if(!item)return;
    window.parent.postMessage({linkReadAskSelection:{mode:'draft',text:item.quote,startCue:item.startSegmentIndex,
      endCue:item.endSegmentIndex??item.startSegmentIndex,timeLabel:item.timeLabel}},'*');
    closeUserHighlightPopover();
  });
  for(const button of swatches)button.addEventListener('click',()=>{color=button.dataset.hlColor;reflectColor()});
  note.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&(event.metaKey||event.ctrlKey)&&!event.isComposing&&editing){
      event.preventDefault();saveEdit('update',editing);
    }
  });
  document.addEventListener('pointerdown',event=>{
    if(!popover.contains(event.target))closeUserHighlightPopover();
  });
  window.addEventListener('resize',positionEditor);
  window.addEventListener('scroll',positionEditor,{passive:true});

  function renderCards(){
    const fragment=document.createDocumentFragment();
    for(const item of highlights){
      const element=template.content.firstElementChild.cloneNode(true);
      element.dataset.hlCard=item.id;
      element.dataset.hlColor=item.color;
      $('blockquote',element).textContent=item.quote;
      const comment=$('.user-hl-note',element);
      comment.textContent=item.note;
      comment.hidden=!item.note.trim();
      const time=$('.user-hl-time',element);
      if(isCue(item.startSegmentIndex)&&cueParagraph(item.startSegmentIndex)&&item.timeLabel){
        time.href='#cue-'+item.startSegmentIndex;
        time.textContent=item.timeLabel;
        time.hidden=false;
      }
      fragment.append(element);
    }
    cards.replaceChildren(fragment);
    personal.hidden=highlights.length===0;
    if(ai)$('h2',ai).hidden=personal.hidden;
    tab.hidden=personal.hidden&&!ai;
    if(!tab.hidden){tab.id='tab-highlights';tab.dataset.tab='highlights'}
    tabNames.splice(0,tabNames.length,...$$('.tab:not([hidden])').map(button=>button.dataset.tab));
    if(tab.hidden&&activeTab==='highlights'){showTab('transcript');$('#tab-transcript').focus({preventScroll:true})}
    else fitTabs();
  }
  cards.addEventListener('click',async event=>{
    const button=event.target.closest('button');
    const item=get(button?.closest('[data-hl-card]')?.dataset.hlCard);
    if(!item)return;
    if(button.hasAttribute('data-hl-copy')){
      const content=document.createElement('blockquote');
      content.textContent=item.quote;
      const source=document.createElement('p');
      const details=[personal.dataset.copyIdentity,item.timeLabel?`${t('Time')}: ${item.timeLabel}`:null].filter(Boolean);
      details.forEach((part,index)=>{if(index)source.append(document.createElement('br'));source.append(part)});
      if(personal.dataset.copySource){
        source.append(document.createElement('br'));
        const link=document.createElement('a');
        link.href=personal.dataset.copySource;
        link.textContent=link.href;
        source.append(link);
        details.push(link.href);
      }
      try{await copyRich(content.outerHTML+source.outerHTML,item.quote+'\n\n'+details.join('\n'));toast(t('Copied'))}
      catch{toast(t('Could not copy. Check clipboard permissions.'))}
    }else if(editable()){
      if(button.hasAttribute('data-hl-edit'))openEditor(item.id,button);
      if(button.hasAttribute('data-hl-delete'))saveEdit('delete',item.id);
    }
  });

  const body=$('.article-body');
  const openMark=event=>{
    const mark=event.target.closest('.user-hl');
    if(mark&&editable())openEditor(mark.dataset.hlId,mark);
  };
  body.addEventListener('click',event=>{if(window.getSelection()?.isCollapsed)openMark(event)});
  body.addEventListener('keydown',event=>{
    if(event.target.matches('.user-hl')&&['Enter',' '].includes(event.key)){
      event.preventDefault();openMark(event);
    }
  });
  function markAccess(){
    const seen=new Set();
    for(const mark of $$('.user-hl',body)){
      const id=mark.dataset.hlId,track=mark.closest('.reading-original,.reading-translation')?.className||'';
      const item=get(id);
      if(!item)continue;
      if(item.note.trim())mark.dataset.hasNote='true';
      else delete mark.dataset.hasNote;
      mark.dataset.hlColor=item.color;
      if(!seen.has(id+track)&&editable()){
        mark.tabIndex=0;
        mark.setAttribute('role','button');
        mark.setAttribute('aria-label',t('Edit highlight')+' · '+item.quote);
        seen.add(id+track);
      }
    }
  }

  function textBlocks(selector){
    let offset=0;
    return $$(selector,body).map(paragraph=>{
      const scope=paragraph.closest('.reading-paragraph');
      const nodes=[],walker=document.createTreeWalker(paragraph,NodeFilter.SHOW_TEXT|NodeFilter.SHOW_ELEMENT);
      let raw='',node;
      while((node=walker.nextNode())){
        if(node.nodeType===Node.TEXT_NODE&&!node.parentElement.closest('.para-time')){
          nodes.push({node,start:raw.length});
          raw+=node.nodeValue;
        }else if(node.nodeName==='BR')raw+=' ';
      }
      const boundaries=[];
      let extra=0;
      const text=raw.replace(/\s+/gu,(space,at)=>{
        if(space.length>1){
          const point=at-extra+1;
          extra+=space.length-1;
          boundaries.unshift([point,extra]);
        }
        return ' ';
      });
      const block={text,nodes,left:offset,right:offset+text.length,boundaries,
        cueStart:Number(scope.dataset.cueStart),cueEnd:Number(scope.dataset.cueEnd),ranges:[]};
      offset=block.right+1;
      return block;
    });
  }
  function wrapTrack(selector){
    const blocks=textBlocks(selector),text=blocks.map(block=>block.text).join(' ');
    for(const item of highlights){
      const quote=item.quote.replace(/\s+/gu,' ');
      if(!quote)continue;
      const {startSegmentIndex:start,endSegmentIndex:end}=item;
      const range=isCue(start)?blocks.filter(block=>block.cueStart<=(end??start)&&block.cueEnd>=start):[];
      let at=range.length?text.indexOf(quote,range[0].left):-1;
      if(at<0||at+quote.length>range[range.length-1].right)at=text.indexOf(quote);
      if(at<0)continue;
      for(const block of blocks){
        const left=Math.max(at,block.left)-block.left,right=Math.min(at+quote.length,block.right)-block.left;
        if(left>=right)continue;
        const raw=offset=>offset+(block.boundaries.find(([point])=>point<=offset)?.[1]||0);
        block.ranges.push({start:raw(left),end:raw(right),item});
      }
    }
    for(const block of blocks){
      if(!block.ranges.length)continue;
      for(const {node,start} of block.nodes){
        const end=start+node.length;
        const ranges=block.ranges.filter(range=>range.start<end&&range.end>start);
        if(!ranges.length)continue;
        const points=[...new Set([start,end,...ranges.flatMap(range=>[Math.max(start,range.start),Math.min(end,range.end)])])].sort((a,b)=>a-b);
        const fragment=document.createDocumentFragment();
        for(let index=1;index<points.length;index++){
          const left=points[index-1],right=points[index];
          let part=document.createTextNode(node.nodeValue.slice(left-start,right-start));
          for(const range of ranges){
            if(range.start>left||range.end<right)continue;
            const mark=document.createElement('mark');
            mark.className='user-hl';
            mark.dataset.hlId=range.item.id;
            mark.append(part);
            part=mark;
          }
          fragment.append(part);
        }
        node.replaceWith(fragment);
      }
    }
  }
  function renderMarks(){
    const selectedHit=hit;
    clearHighlights();
    const parents=new Set();
    for(const mark of $$('.user-hl',body).reverse()){
      parents.add(mark.parentNode);
      mark.replaceWith(...mark.childNodes);
    }
    parents.forEach(parent=>parent.normalize());
    if(highlights.length){
      wrapTrack('.reading-paragraph:not(.is-translated-block),.reading-original');
      wrapTrack('.reading-translation');
    }
    markAccess();
    if(lastQuery){
      search(false);
      hits[hit]?.marks.forEach(mark=>mark.classList.remove('current-hit'));
      hit=Math.min(Math.max(selectedHit,0),hits.length-1);
      hits[hit]?.marks.forEach(mark=>mark.classList.add('current-hit'));
      paintSearch();
    }
  }
  function sync(data){
    const result=pendingEdit&&data.requestId===pendingEdit.requestId?pendingEdit:null;
    if(result){
      pendingEdit=null;
      save.disabled=remove.disabled=false;
      if(!data.error&&editing===result.id)closeUserHighlightPopover(true);
    }
    if(data.error){toast(data.error);return}
    if(!Array.isArray(data.highlights))return;
    const incoming=data.highlights.filter(item=>item&&typeof item.id==='string'&&typeof item.quote==='string'&&
      typeof item.note==='string'&&colors.includes(item.color));
    const changed=incoming.length!==highlights.length||incoming.some((item,index)=>
      ['id','quote','startSegmentIndex','endSegmentIndex'].some(key=>item[key]!==highlights[index]?.[key]));
    highlights=incoming;
    const activeCard=document.activeElement?.closest('[data-hl-card]')?.dataset.hlCard;
    if(changed)renderMarks();else markAccess();
    renderCards();
    if(activeCard)focusTarget(activeCard)?.focus({preventScroll:true});
    if(editing&&!anchor?.isConnected){
      anchor=focusTarget(editing);
      if(anchor&&get(editing))positionEditor();else closeUserHighlightPopover();
    }
    if(data.openNoteId&&get(data.openNoteId)){
      const target=visibleMark(data.openNoteId);
      if(target)openEditor(data.openNoteId,target);
      else{
        showTab('highlights');
        const edit=card(data.openNoteId)?.querySelector('[data-hl-edit]');
        edit?.scrollIntoView({block:'nearest'});
        openEditor(data.openNoteId,edit);
      }
    }
  }
  markAccess();
  window.addEventListener('message',event=>{
    if(editable()&&event.source===window.parent&&isAllowedHostOrigin(event.origin)&&
      event.data?.linkReadCommand==='sync-user-highlights')sync(event.data);
  });
}
setupUserHighlights();
// Standalone HTML and the static shelf share browser-local reading flags.
// Embedded desktop readers hide these controls and use the app's durable toolbar.
const actions=$('[data-reading-actions]'),stateStore='linkread-reading-state-v1';
if(actions){
  const stateKey=actions.dataset.readingKey;
  const initial={isRead:actions.dataset.isRead==='true',isStarred:actions.dataset.isStarred==='true'};
  let state={...initial};
  function storedMap(){
    const value=JSON.parse(localStorage.getItem(stateStore)||'{}');
    return value&&typeof value==='object'&&!Array.isArray(value)?value:{};
  }
  function sync(){
    state={...initial};
    try{const saved=storedMap()[stateKey];if(saved&&typeof saved.isRead==='boolean'&&typeof saved.isStarred==='boolean')state={isRead:saved.isRead,isStarred:saved.isStarred}}catch(e){}
    paint();
  }
  function paint(){
    const complete=$('[data-reading-complete]',actions),label=t(state.isRead?'Mark Unread':'Mark Complete');
    complete.setAttribute('aria-pressed',String(state.isRead));complete.setAttribute('aria-label',label);complete.title=label;
    const star=$('[data-reading-star]',actions);star.setAttribute('aria-pressed',String(state.isStarred));$('span',star).textContent=t(state.isStarred?'Starred':'Star');
  }
  function toggle(key){
    const next={...state,[key]:!state[key]};
    try{const all=storedMap();localStorage.setItem(stateStore,JSON.stringify({...all,[stateKey]:next}));state=next;paint();window.dispatchEvent(new CustomEvent('linkread-reading-state-change',{detail:{key:stateKey,...next}}))}
    catch(e){toast(t('Could not save reading status in this browser.'))}
  }
  $('[data-reading-complete]',actions).addEventListener('click',()=>toggle('isRead'));
  $('[data-reading-star]',actions).addEventListener('click',()=>toggle('isStarred'));
  window.addEventListener('storage',event=>{if(event.key===stateStore)sync()});
  window.addEventListener('pageshow',sync);
  sync();
}
$('[data-refresh-shownotes]')?.addEventListener('click',()=>{
  if(isDesktopEmbedded())window.parent.postMessage({linkReadRefreshShownotes:true},'*');
});
const article=$('.article-body');
const preferencesKey='linkread-reading-preferences-v1',readingText=$$('.article-body,.shownotes-copy');
const defaultAppearance={fontSize:17,lineWidth:'standard',lineSpacing:'standard',fontFamily:'sans',customFont:'',showHighlights:true,showCover:true};
const forbiddenFontChars=/[\x00-\x1f\x7f-\x9f<>{};:"'\\/()*]/;
function cleanCustomFont(value){
  if(typeof value!=='string')return '';
  const trimmed=value.trim();
  return trimmed&&trimmed.length<=128&&!forbiddenFontChars.test(trimmed)?trimmed:'';
}
function parseReadingDefaults(){
  const base={...defaultAppearance};
  try{
    const saved=JSON.parse($('#linkread-reading-defaults')?.textContent||'null');
    if(!saved||typeof saved!=='object'||Array.isArray(saved))return base;
    if(Number.isInteger(saved.fontSize)&&saved.fontSize>=14&&saved.fontSize<=26)base.fontSize=saved.fontSize;
    if(saved.lineWidth==='narrow'||saved.lineWidth==='standard'||saved.lineWidth==='wide')base.lineWidth=saved.lineWidth;
    if(saved.lineSpacing==='compact'||saved.lineSpacing==='standard'||saved.lineSpacing==='relaxed')base.lineSpacing=saved.lineSpacing;
    base.customFont=cleanCustomFont(saved.customFont);
    if(saved.fontFamily==='serif'||saved.fontFamily==='sans'||(saved.fontFamily==='custom'&&base.customFont))base.fontFamily=saved.fontFamily;
    if(typeof saved.showHighlights==='boolean')base.showHighlights=saved.showHighlights;
    if(typeof saved.showCover==='boolean')base.showCover=saved.showCover;
  }catch{}
  return base;
}
const bakedDefaults=parseReadingDefaults();
function parseAppearance(raw){
  const defaults={version:1,...bakedDefaults};
  try{
    const saved=JSON.parse(raw||'null');
    if(!saved||typeof saved!=='object'||Array.isArray(saved)||saved.version!==1)return defaults;
    if(Number.isInteger(saved.fontSize)&&saved.fontSize>=14&&saved.fontSize<=26)defaults.fontSize=saved.fontSize;
    if(saved.lineWidth==='narrow'||saved.lineWidth==='standard'||saved.lineWidth==='wide')defaults.lineWidth=saved.lineWidth;
    if(saved.lineSpacing==='compact'||saved.lineSpacing==='standard'||saved.lineSpacing==='relaxed')defaults.lineSpacing=saved.lineSpacing;
    if(saved.customFont!==undefined)defaults.customFont=cleanCustomFont(saved.customFont);
    if(saved.fontFamily==='serif'||saved.fontFamily==='sans'||(saved.fontFamily==='custom'&&defaults.customFont))defaults.fontFamily=saved.fontFamily;
    if(typeof saved.showHighlights==='boolean')defaults.showHighlights=saved.showHighlights;
    if(typeof saved.showCover==='boolean')defaults.showCover=saved.showCover;
  }catch{}
  return defaults;
}
let appearance=parseAppearance(null);
function appearanceStatus(saved){
  const status=$('#appearance-status');
  status.textContent=t(saved?'Transcript & Shownotes · Saved across articles':'Applies here; preferences could not be saved.');
  if(saved)delete status.dataset.error;else status.dataset.error='true';
}
if(!isDesktopEmbedded()){
  try{appearance=parseAppearance(localStorage.getItem(preferencesKey))}catch{appearanceStatus(false)}
}
function paintAppearance(){
  const rootStyle=document.documentElement.style;
  rootStyle.setProperty('--reading-font-size',`${appearance.fontSize}px`);
  if(appearance.customFont)rootStyle.setProperty('--font-reading-custom',`"${appearance.customFont}", var(--font)`);
  else rootStyle.removeProperty('--font-reading-custom');
  readingText.forEach(element=>element.style.fontSize='');
  document.documentElement.dataset.readingWidth=appearance.lineWidth;
  document.documentElement.dataset.readingSpacing=appearance.lineSpacing;
  document.documentElement.dataset.readingFont=(appearance.fontFamily==='custom'&&!appearance.customFont)?'sans':appearance.fontFamily;
  document.documentElement.dataset.readingHighlights=appearance.showHighlights?'on':'off';
  document.documentElement.dataset.readingCover=appearance.showCover?'show':'hide';
  const size=Math.round(parseFloat(getComputedStyle(article).fontSize))||appearance.fontSize;
  $('#font-status').textContent=`${size} px`;
  $('#font-decrease').disabled=appearance.fontSize<=14;$('#font-increase').disabled=appearance.fontSize>=26;
  const customBtn=$('button[data-reading-font="custom"]');
  if(customBtn){
    customBtn.hidden=!appearance.customFont;
    if(appearance.customFont)customBtn.title=appearance.customFont;
  }
  const moreBtn=$('#reader-more-settings');
  if(moreBtn)moreBtn.hidden=!isDesktopEmbedded();
  const defaults=isDesktopEmbedded()?defaultAppearance:bakedDefaults;
  const isDefault=Object.keys(defaults).every(key=>appearance[key]===defaults[key]);
  $('#font-reset').disabled=isDefault;
  $$('[data-reading-font]').filter(button=>button.tagName==='BUTTON').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.readingFont===document.documentElement.dataset.readingFont)));
  $$('[data-reading-width]').filter(button=>button.tagName==='BUTTON').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.readingWidth===appearance.lineWidth)));
  $$('[data-reading-spacing]').filter(button=>button.tagName==='BUTTON').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.readingSpacing===appearance.lineSpacing)));
}
function changeAppearance(patch){
  const restore=readingPosition?.preserveLayout();
  if(patch===null){
    if(isDesktopEmbedded()){
      appearance={version:1,...defaultAppearance};
      paintAppearance();
      window.parent.postMessage({linkReadReadingUpdate:{theme:'auto',...defaultAppearance}},'*');
      restore?.();
      return;
    }
    appearance=parseAppearance(null);
    paintAppearance();
    try{localStorage.setItem(preferencesKey,JSON.stringify(appearance));appearanceStatus(true)}catch{appearanceStatus(false)}
    restore?.();
    return;
  }
  appearance={...appearance,...patch};
  paintAppearance();
  if(isDesktopEmbedded()){
    window.parent.postMessage({linkReadReadingUpdate:patch},'*');
    appearanceStatus(true);
  }else{
    try{
      localStorage.setItem(preferencesKey,JSON.stringify(appearance));
      appearanceStatus(true);
    }catch{
      appearanceStatus(false);
      toast(t('Reading appearance could not be saved in this browser.'));
    }
  }
  restore?.();
}
function applyHostReading(incoming,effectiveTheme){
  if(!incoming||typeof incoming!=='object')return;
  const restore=readingPosition?.preserveLayout();
  const next={...appearance};
  if(Number.isInteger(incoming.fontSize)&&incoming.fontSize>=14&&incoming.fontSize<=26)next.fontSize=incoming.fontSize;
  if(incoming.lineWidth==='narrow'||incoming.lineWidth==='standard'||incoming.lineWidth==='wide')next.lineWidth=incoming.lineWidth;
  if(incoming.lineSpacing==='compact'||incoming.lineSpacing==='standard'||incoming.lineSpacing==='relaxed')next.lineSpacing=incoming.lineSpacing;
  if(incoming.customFont!==undefined)next.customFont=cleanCustomFont(incoming.customFont);
  if(incoming.fontFamily==='serif'||incoming.fontFamily==='sans'||(incoming.fontFamily==='custom'&&next.customFont))next.fontFamily=incoming.fontFamily;
  else if(incoming.fontFamily==='custom')next.fontFamily='sans';
  if(typeof incoming.showHighlights==='boolean')next.showHighlights=incoming.showHighlights;
  if(typeof incoming.showCover==='boolean')next.showCover=incoming.showCover;
  appearance=next;
  if(validTheme(effectiveTheme)){
    document.documentElement.dataset.theme=effectiveTheme;
    syncThemeButtons();
  }
  paintAppearance();
  restore?.();
}
window.linkreadApplyReading=applyHostReading;
window.linkreadEnableDesktopControls=()=>{const moreBtn=$('#reader-more-settings');if(moreBtn)moreBtn.hidden=false;paintAppearance();enableSelectionPill()};
function changeFont(step){changeAppearance({fontSize:Math.max(14,Math.min(26,appearance.fontSize+step))})}
paintAppearance();
window.addEventListener('resize',()=>{paintAppearance()});
window.addEventListener('storage',event=>{
  if(isDesktopEmbedded()||event.storageArea!==localStorage)return;
  if(event.key!==preferencesKey&&event.key!==null)return;
  const restore=readingPosition?.preserveLayout();appearance=parseAppearance(event.newValue);paintAppearance();appearanceStatus(true);restore?.();
});
$('#font-decrease').addEventListener('click',()=>changeFont(-1));
$('#font-increase').addEventListener('click',()=>changeFont(1));
$('#font-reset').addEventListener('click',()=>changeAppearance(null));
$('#reader-more-settings')?.addEventListener('click',()=>{closePopovers();if(isDesktopEmbedded())window.parent.postMessage({linkReadOpenSettings:'reading'},'*')});
$$('button[data-reading-font]').forEach(button=>button.addEventListener('click',()=>changeAppearance({fontFamily:button.dataset.readingFont})));
$$('button[data-reading-width]').forEach(button=>button.addEventListener('click',()=>changeAppearance({lineWidth:button.dataset.readingWidth})));
$$('button[data-reading-spacing]').forEach(button=>button.addEventListener('click',()=>changeAppearance({lineSpacing:button.dataset.readingSpacing})));
function printArticle(){closePopovers();window.print()}
$('#print-page').addEventListener('click',printArticle);
window.addEventListener('message',event=>{
  if(!isDesktopEmbedded()||event.source!==window.parent||!isAllowedHostOrigin(event.origin))return;
  if(event.data?.linkReadCommand==='search')openSearch();
  if(event.data?.linkReadCommand==='print')printArticle();
  if(event.data?.linkReadCommand==='toggle-contents'&&contentsTool?.hidden===false)contentsToggle.click();
  if(event.data?.linkReadCommand==='jump-cue'){
    const {startCue,endCue}=event.data;
    if(endCue===undefined||(endCue>=startCue&&cueParagraph(endCue)))goCue(startCue);
  }
});
readingPosition=window.LinkReadReadingPosition?.create({
  key:$('[data-reading-key]')?.dataset.readingKey,tabNames,
  getActiveTab:()=>activeTab,activateTab:name=>showTab(name,false,false),notice:toast,
});
window.linkreadReadingPosition=readingPosition;
const explicitNavigation=applyHash(true);
readingPosition?.start(explicitNavigation);
})();
