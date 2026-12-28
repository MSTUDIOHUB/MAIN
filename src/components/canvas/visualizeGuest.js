// Loaded as text inside QuickJS. All objects here are copies, never real DOM handles.
(function build(elements) {
  const jobs = new Map()
  const table = new Map()
  const writes = []
  const write = (id, key, value) => {
    if (writes.length >= 512) throw Error("Too many changes")
    writes.push([id, key, String(value).slice(0, 2048)])
  }
  for (const data of elements) {
    const id = data.id
    const style = new Proxy({
      setProperty(k, v) { write(id, "style."+k, v) }
    }, {set(target, k, v) { write(id, "style."+k, v); target[k]=v; return true }})
    const node = {
      id, style, tagName: data.tagName, type: data.type, min: data.min, max: data.max, step: data.step,
      get valueAsNumber() { return +this.value },
      set valueAsNumber(n) { this.value=n },
      get innerText() { return this.textContent },
      set innerText(v) { this.textContent=v },
      get innerHTML() { throw Error("Use textContent instead of innerHTML") },
      set innerHTML(v) { throw Error("Use textContent instead of innerHTML") },
      setAttribute(key,v) { write(id, "attr."+key,v) },
      addEventListener(type, handler) {
        if (!["input","change","click"].includes(type)) throw Error("Unsupported event: "+type)
        const key=id+" "+type
        if (!jobs.has(key)) jobs.set(key,[])
        jobs.get(key).push(handler)
      }
    }
    for(const key of ["value","textContent","className","checked","hidden","disabled"]) {
      Object.defineProperty(node, key, {
        get(){return data[key]},
        set(v){
          data[key]=["checked","hidden","disabled"].includes(key)?!!v:String(v)
          write(id,key,data[key])
        }
      })
    }
    table.set(id,{node,data})
  }
  const all = Array.from(table.values(),v=>v.node)
  const select = query => all.filter(n=>query==="#"+n.id ||
    query.startsWith(".") && n.className.split(/\s+/).includes(query.slice(1)) ||
    n.tagName.toLowerCase()===query.toLowerCase())
  globalThis.document = {
    getElementById(id) {return table.get(id)?.node ?? null},
    querySelector(q) {return select(q)[0] ?? null},
    querySelectorAll: select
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
      const target=table.get(event.id)?.node
      const e={type:event.type, target, currentTarget:target, preventDefault(){}}
      const handlers=jobs.get(event.id+" "+event.type) ?? []
      for(const fn of handlers) fn.call(target,e)
      target?.["on"+event.type]?.call(target,e)
    }
    return JSON.stringify(writes.splice(0))
  }
})
