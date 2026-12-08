import { mountArchives } from './archive.js';
import { mountAutomation } from './automation.js';
import { mountBlogStudio } from './blog.js';
import { mountCollection } from './collection.js';
import { mountComments } from './comments.js';
import { mountDiscovery } from './discovery.js';
import { mountMusicLibrary } from './music.js';
import { mountPublisher } from './publisher.js';
import { mountQueue } from './queue.js';

export function mountWorkspace(ui) {
  const queue=mountQueue(ui);
  const sharedUi={...ui,queue};
  const comments=mountComments(sharedUi);
  const publisher=mountPublisher(sharedUi);
  const automation=mountAutomation(sharedUi);
  const music=mountMusicLibrary(sharedUi);
  const archives=mountArchives(sharedUi);
  const discovery=mountDiscovery(sharedUi,archives);
  const collection=mountCollection(sharedUi,{
    loadBookmarks:()=>discovery.loadLibrary(),
    onOpenPublish:()=>{ location.hash='publish'; },
  });
  const blog=mountBlogStudio(sharedUi,{
    onCollected:()=>{ location.hash='collection'; },
  });
  const sections=[...document.querySelectorAll('[data-screen]')];
  const links=[...document.querySelectorAll('nav a[data-route]')];
  for(const jump of document.querySelectorAll('[data-jump]')) {
    jump.addEventListener('click',()=>{ location.hash=jump.dataset.jump; });
  }
  function renderRoute() {
    const rawHash=location.hash.slice(1);
    let route=rawHash;
    if (['overview','douyin','sources','translation','logs'].includes(route)) route='settings';
    if (['archives','library'].includes(route)) route='collection';
    if (['queue','publish-queue'].includes(route)) route='publish';
    if(!sections.some(section=>section.dataset.screen===route)) route='search';
    for(const section of sections) section.hidden=section.dataset.screen!==route;
    for(const link of links) {
      if(link.dataset.route===route) link.setAttribute('aria-current','page');
      else link.removeAttribute('aria-current');
    }
    if(route==='collection') {
      if(rawHash==='library') collection.showTab('bookmarks');
      else collection.load();
    }
    if(route==='blog') blog.load();
    if(route==='music') music.load();
    if(route==='automation') automation.load();
    if(route==='works') publisher.ensureWorksLoaded();
    if(route==='comments') void comments.restoreWorks();
    if(route==='settings') ui.loadLogs?.();
    queue.renderRouteChanged();
    if(route==='publish') {
      void publisher.loadStagingDesk();
      void queue.refresh();
      publisher.loadDrafts();
    }
    if (['#douyin','#sources','#translation','#logs'].includes(location.hash)) {
      document.getElementById(location.hash.slice(1))?.scrollIntoView();
    } else if (rawHash==='queue' || rawHash==='publish-queue') {
      document.getElementById('publish-queue-panel')?.scrollIntoView({behavior:'smooth'});
    } else window.scrollTo(0,0);
  }
  window.addEventListener('hashchange',renderRoute);
  document.getElementById('workspace-dialog').addEventListener('cancel',event=>{
    if (event.currentTarget.querySelector('[data-commit]:disabled')) event.preventDefault();
  });
  renderRoute();
  return {
    setAccounts(accounts) {
      comments.setAccounts(accounts);
      let changed=false;
      for(const select of document.querySelectorAll('[data-douyin-accounts]')) {
        const current=select.value;
        const signature=accounts.map(account=>`${account.name}:${account.handle ?? ''}`).join('|');
        if(select.dataset.signature===signature) continue;
        select.dataset.signature=signature;
        select.replaceChildren();
        if(!accounts.length) select.append(new Option('请先在设置中绑定账号',''));
        for(const account of accounts) select.append(new Option(
          account.handle ? `${account.name} · ${account.handle}` : `${account.name}（未绑定）`,account.name,
        ));
        if(accounts.some(account=>account.name===current)) select.value=current;
        if(select.id==='publish-account' && select.value!==current) changed=true;
      }
      if(changed) publisher.accountChanged();
    },
  };
}
