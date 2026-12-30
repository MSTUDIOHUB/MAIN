// Loaded as text inside QuickJS. All objects here are copies, never real DOM handles.
(function build(elements) {
  const jobs = new Map()
  const table = new Map()
  const writes = []
  const write = (id, key, value) => {
    if (writes.length >= 512) throw Error("Too many changes")
    writes.push([id, key, String(value).slice(0, 2048)])
  }
  function* ancestors(node) {
    for(let current = node; current; current = table.get(current.data.parent)) yield current
  }
  const classes = node => new Set(node.className.split(/\s+/).filter(Boolean))
  for (const data of elements) {
    const id = data.key
    const styles = new Map(Object.entries(data.styles))
    const attrs = new Map(Object.entries(data.attributes))
    const cssName = k => k.startsWith("--") ? k : k.replace(/[A-Z]/g, c => "-" + c.toLowerCase())
    const style = new Proxy({
      getPropertyValue(k) { return styles.get(k) ?? "" },
      setProperty(k, v) { styles.set(k,String(v)); write(id, "style."+k, v) },
      removeProperty(k) { const old=this.getPropertyValue(k); this.setProperty(k,""); return old }
    }, {
      get(target,k) { return typeof k !== "string" || k in target ? target[k] : target.getPropertyValue(cssName(k)) },
      set(target,k,v) { target.setProperty(cssName(k),v); return true }
    })
    const node = {
      id: data.id, dataset: data.dataset, style, tagName: data.tagName, type: data.type, name: data.name,
      min: data.min, max: data.max, step: data.step,
      get valueAsNumber() { return +this.value },
      set valueAsNumber(n) { this.value=n },
      get innerText() { return this.textContent },
      set innerText(v) { this.textContent=v },
      get innerHTML() { throw Error("Use textContent instead of innerHTML") },
      set innerHTML(v) { write(id, "formattedText", v) },
      querySelector(q) {return this.querySelectorAll(q)[0] ?? null},
      querySelectorAll(q) {
        return select(q).filter(n => Array.from(ancestors(table.get(n.data.parent))).some(p => p.node === node)).map(n => n.node)
      },
      closest(q) {
        const matches=new Set(select(q))
        for (const record of ancestors(table.get(id))) if (matches.has(record)) return record.node
        return null
      },
      classList: {
        contains(c) {return classes(node).has(c)},
        add(...names) {node.className = [...new Set([...classes(node), ...names])].join(" ")},
        remove(...names) {node.className = [...classes(node)].filter(c => !names.includes(c)).join(" ")},
        toggle(c, force = !this.contains(c)) {if(force) this.add(c); else this.remove(c); return !!force}
      },
      getAttribute(key) { return attrs.get(key) ?? null },
      hasAttribute(key) { return attrs.has(key) },
      setAttribute(key,v) {
        attrs.set(key,String(v))
        if (key==="class") data.className=String(v)
        write(id, "attr."+key,v)
      },
      addEventListener(type, handler) {
        if (!["input","change","click"].includes(type)) throw Error("Unsupported event: "+type)
        const key=id+" "+type
        if (!jobs.has(key)) jobs.set(key,[])
        jobs.get(key).push(handler)
      }
    }
    for(const key of ["value","textContent","className","checked","hidden","disabled","open","selected"]) {
      Object.defineProperty(node, key, {
        get(){return data[key]},
        set(v){
          data[key]=["checked","hidden","disabled","open","selected"].includes(key)?!!v:String(v)
          if (key==="className") attrs.set("class",data[key])
          write(id,key,data[key])
        }
      })
    }
    table.set(id,{node,data})
  }
  const all = Array.from(table.values())
  // Match only the bounded element snapshot inside the VM. Radio groups
  // share a name and may be queried again after every change.
  const select = query => {
    const group = /^(input)?(?:\[(name|type)=(?:"([^"]*)"|'([^']*)'|([\w.-]+))\])?(:checked)?$/.exec(query)
    if (group && query) {
      const [,tag,attr,quoted,single,bare,checked] = group
      return all.filter(({node:n}) => (!tag || n.tagName === "INPUT") &&
        (!attr || n[attr] === (quoted ?? single ?? bare)) && (!checked || n.checked))
    }
    return all.filter(({node:n})=>query==="#"+n.id ||
      query.startsWith(".") && n.className.split(/\s+/).includes(query.slice(1)) ||
      n.tagName.toLowerCase()===query.toLowerCase())
  }
  globalThis.document = {
    getElementById(id) {return table.get(id)?.data.id ? table.get(id).node : null},
    querySelector(q) {return select(q)[0]?.node ?? null},
    querySelectorAll(q) {return select(q).map(n=>n.node)}
  }
  globalThis.window = globalThis
  globalThis.console = {log(){},warn(){},error(){}}
  return function dispatch(event) {
    if (event) {
      for (const [id, value, checked] of event.inputs) {
        const record=table.get(id)
        if (!record) continue
        record.data.value=value
        record.data.checked=checked
      }
      const target=table.get(event.id)
      let stopped=false
      const e={type:event.type, target:target?.node, preventDefault(){}, stopPropagation(){stopped=true}}
      for (const {node,data} of ancestors(target)) {
        e.currentTarget=node
        for(const fn of jobs.get(data.key+" "+event.type) ?? []) fn.call(node,e)
        node["on"+event.type]?.call(node,e)
        if(stopped) break
      }
    }
    return JSON.stringify(writes.splice(0))
  }
})
