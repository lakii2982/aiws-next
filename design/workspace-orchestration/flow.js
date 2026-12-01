(() => {
  'use strict';
  const palette={normal:'#84928b',revision:'#b26748',superseded:'#a9ada7'};
  let current=null, resized;
  const host=()=>document.getElementById('flowViewport');
  function tag(name,cls,text) {
    const item=document.createElement(name);
    if (cls) item.className=cls;
    if (text) item.textContent=text;
    return item;
  }
  function svg(name,attrs) {
    const item=document.createElementNS('http://www.w3.org/2000/svg',name);
    for (const [key,value] of Object.entries(attrs)) item.setAttribute(key,value);
    return item;
  }

  function levelsOf(nodes,edges) {
    const levels=[], pending=new Set(nodes.map(node=>node.id)), ready=new Set();
    const predecessors=new Map(nodes.map(node=>[node.id,[]]));
    for (const edge of edges) {
      if (edge.kind!=='superseded') predecessors.get(edge.to).push(edge.from);
    }
    while (pending.size) {
      const level=[...pending].filter(id=>predecessors.get(id).every(input=>ready.has(input)));
      if (!level.length) throw new Error('当前任务计划存在循环依赖');
      levels.push(level);
      for (const id of level) {ready.add(id);pending.delete(id);}
    }
    return levels;
  }
  function place(nodes,edges,available) {
    const levels=levelsOf(nodes,edges), depth=levels.length, breadth=Math.max(...levels.map(level=>level.length));
    const horizontal=available>=Math.min(depth,4)*150+Math.min(depth-1,3)*54+44;
    const fold=horizontal && breadth===1 && depth>4;
    const columns=horizontal ? (fold?Math.ceil(depth/2):depth) : breadth;
    const rows=horizontal ? (fold?2:breadth) : depth;
    const padX=available<500?9:28, padY=26;
    const minGap=horizontal?55:14;
    const w=Math.max(115,Math.min(horizontal?196:183,Math.floor((available-2*padX-(columns-1)*minGap)/columns)));
    const h=104;
    const gapX=columns===1?0:Math.max(minGap,Math.min(104,(available-2*padX-columns*w)/(columns-1)));
    const gapY=horizontal ? (fold?62:38) : 45;
    const spanX=columns*w+(columns-1)*gapX, spanY=rows*h+(rows-1)*gapY;
    const width=Math.max(available,spanX+padX*2);
    const left=(width-spanX)/2, points=new Map();
    levels.forEach((ids,rank)=>ids.forEach((id,i)=>{
      let col,row;
      if (fold) {row=Math.floor(rank/columns);col=row===0?rank:2*columns-1-rank;}
      else if (horizontal) {col=rank;row=(breadth-ids.length)/2+i;}
      else {col=(breadth-ids.length)/2+i;row=rank;}
      points.set(id,{x:left+col*(w+gapX),y:padY+row*(h+gapY),row,col});
    }));
    return {points,w,h,width,height:spanY+2*padY,vertical:!horizontal,fold};
  }

  function route(edge,layout) {
    const {points,w,h,fold,vertical}=layout;
    const a=points.get(edge.from), b=points.get(edge.to);
    const fmt=(x,y)=>x+' '+y;
    if (edge.kind==='superseded' && !fold) {
      const y=a.y+h/2, end=b.y+h/2;
      const outside=a.x-22;
      return {d:'M '+fmt(a.x,y)+' Q '+fmt(outside,y)+' '+fmt(outside,y+20)+' V '+(end-20)+' Q '+fmt(outside,end)+' '+fmt(b.x,end),
        x:outside+2,y:(y+end)/2,rotate:-90};
    }
    if (vertical || (fold && a.row!==b.row)) {
      const sx=a.x+w*(edge.kind==='superseded'?.32:.50), ex=b.x+w*(edge.kind==='superseded'?.65:.50);
      const sy=a.y+h, ey=b.y, mid=(sy+ey)/2, same=Math.abs(sx-ex)<1;
      return {d:'M '+fmt(sx,sy)+' C '+fmt(sx,mid)+' '+fmt(ex,mid)+' '+fmt(ex,ey),
        x:same?sx+9:(sx+ex)/2,y:same?mid+4:mid-7,anchor:same?'start':'middle'};
    }
    const right=b.col>a.col, sx=a.x+(right?w:0), ex=b.x+(right?0:w);
    const sy=a.y+h/2, ey=b.y+h/2, mid=(ex+sx)/2;
    return {d:'M '+fmt(sx,sy)+' C '+fmt(mid,sy)+' '+fmt(mid,ey)+' '+fmt(ex,ey),
      x:mid,y:(sy+ey)/2-8};
  }

  function wiresFor(edges,layout) {
    const layer=svg('svg',{class:'task-flow__wires',viewBox:'0 0 '+layout.width+' '+layout.height,'aria-hidden':'true'});
    const defs=svg('defs',{});
    for(const [kind,color] of Object.entries(palette)) {
      const marker=svg('marker',{id:'arrow-'+kind,viewBox:'0 0 8 8',refX:7,refY:4,markerWidth:6,markerHeight:6,orient:'auto'});
      marker.append(svg('path',{d:'M 0 0 L 8 4 L 0 8 z',fill:color}));defs.append(marker);
    }
    layer.append(defs);
    for(const edge of edges) {
      const kind=edge.kind||'normal', r=route(edge,layout);
      const path=svg('path',{class:'task-flow__wire task-flow__wire--'+kind,'data-from':edge.from,'data-to':edge.to,
        d:r.d,stroke:palette[kind]||palette.normal,'marker-end':'url(#arrow-'+kind+')'});
      layer.append(path);
      if (edge.label) {
        const label=svg('text',{class:'task-flow__wire-label',x:r.x,y:r.y,'text-anchor':r.anchor||'middle'});
        if (r.rotate) label.setAttribute('transform','rotate('+r.rotate+' '+r.x+' '+r.y+')');
        label.textContent=edge.label; layer.append(label);
      }
    }
    return layer;
  }
  const symbols={done:'✓',running:'●',queued:'○',returned:'↩',blocked:'!'};
  function shortStatus(node) {
    if (node.liveState) return node.liveState;
    if (node.label?.includes('修订已提交')) return '已处理';
    if (node.status==='done' && node.label?.includes('退回')) return '原稿退回';
    return {done:'完成',running:'进行中',queued:'等待',returned:'退回',blocked:'待派'}[node.status]||node.status;
  }
  function nodeButton(node,point,selected,select,readiness) {
    const btn=tag('button','task-flow__node task-flow__node--'+node.status);
    btn.type='button';btn.dataset.nodeId=node.id;btn.style.left=point.x+'px';btn.style.top=point.y+'px';
    btn.setAttribute('aria-pressed',String(node.id===selected));
    btn.setAttribute('aria-label',[node.title,node.agent,node.source,node.label].join('，'));
    const cap=tag('span','flowNodeCap');
    const state=tag('span','flowState');
    if (node.label?.includes('修订已提交')) btn.classList.add('is-resolved');
    state.append(tag('i','',symbols[node.status]),document.createTextNode(readiness||shortStatus(node)));
    cap.append(tag('span','flowSource',node.source),state);
    btn.append(cap,tag('strong','flowTitle',node.title),tag('span','flowAgent',node.agent));
    btn.addEventListener('click',()=>select(node));
    return btn;
  }
  function legend(edges) {
    const bar=tag('div','task-flow__legend');
    const item=(cls,text)=>{const entry=tag('span');entry.append(tag('i',cls),document.createTextNode(text));bar.append(entry);};
    item('flowLine','当前依赖');
    if (edges.some(e=>e.kind==='revision')) item('flowLine revision','退回修订');
    if (edges.some(e=>e.kind==='superseded')) item('flowLine superseded','已替代路径');
    return bar;
  }
  function draw(options) {
    const viewport=host();if (!viewport || viewport.clientWidth<1) return;
    const sameTask=viewport.dataset.taskId===options.taskId;
    const focused=sameTask?document.activeElement?.dataset.nodeId:null;
    const scroll=sameTask?[viewport.scrollLeft,viewport.scrollTop]:[0,0];
    const layout=place(options.nodes,options.edges,viewport.clientWidth-2);
    viewport.className='task-flow';viewport.dataset.taskId=options.taskId;
    viewport.style.setProperty('--node-width',layout.w+'px');viewport.style.setProperty('--node-height',layout.h+'px');
    const canvas=tag('div','task-flow__canvas');
    canvas.style.width=layout.width+'px';canvas.style.height=layout.height+'px';
    canvas.append(wiresFor(options.edges,layout));
    const buttons=new Map();
    function select(node) {
      options.selectedId=node.id;
      for(const [id,btn] of buttons) btn.setAttribute('aria-pressed',String(id===node.id));
      options.onSelect?.(node);
    }
    for(const node of options.nodes) {
      let readiness='';
      if (node.kind==='join' && node.status==='queued') {
        const prior=options.edges.filter(edge=>edge.to===node.id && edge.kind!=='superseded');
        const ready=prior.filter(edge=>options.nodes.some(n=>n.id===edge.from && n.status==='done')).length;
        readiness=ready+'/'+prior.length+' 已就绪';
      }
      const btn=nodeButton(node,layout.points.get(node.id),options.selectedId,select,readiness);
      buttons.set(node.id,btn);canvas.append(btn);
    }
    viewport.replaceChildren(canvas,legend(options.edges));
    viewport.scrollLeft=scroll[0];viewport.scrollTop=scroll[1];
    if(focused) buttons.get(focused)?.focus({preventScroll:true});
  }
  window.renderTaskFlow=options=>{current=options;draw(options);};
  window.addEventListener('resize',()=>{
    clearTimeout(resized);resized=setTimeout(()=>{if(current) draw(current);},60);
  });
})();
