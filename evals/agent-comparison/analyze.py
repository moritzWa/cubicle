import json,re,sys
def analyze(path):
    ev=[]
    for l in open(path):
        try: ev.append(json.loads(l))
        except: pass
    if not ev: return {}
    ts=[e['timestamp'] for e in ev if 'timestamp' in e]
    top=0; inner=0; errs=0; inp=out=cr=0; cost=0.0; names={}
    for e in ev:
        p=e.get('part',{})
        if e['type']=='tool_use':
            top+=1
            st=p.get('state',{})
            if st.get('status')=='error': errs+=1
            code=json.dumps(st.get('input',{}))
            calls=re.findall(r'tools(?:\.([a-zA-Z_-]+)|\[\\?"([a-zA-Z_-]+)\\?"\])\.?([a-zA-Z_]*)\(',code)
            for a,b,c in calls:
                k=(a or b)+'.'+c; names[k]=names.get(k,0)+1
            inner+=len(calls)
            outtxt=json.dumps(st.get('output',''))+json.dumps(p.get('content',''))
            errs+=len(re.findall(r'isError\\?":\s*true',outtxt))
            nm=p.get('tool'); 
            if nm!='execute': names[nm]=names.get(nm,0)+1
        if e['type']=='step_finish':
            t=p.get('tokens',{}); inp+=t.get('input',0); out+=t.get('output',0)+t.get('reasoning',0); cr+=t.get('cache',{}).get('read',0); cost+=p.get('cost',0) or 0
    return dict(file=path.split('/')[-1], session=ev[0].get('sessionID'), wall_s=round((max(ts)-min(ts))/1000), top_tool_calls=top, inner_tool_calls=inner, tool_errors=errs, tok_in=inp, tok_out=out, tok_cache_read=cr, cost=round(cost,4), calls=names)
for f in sys.argv[1:]: print(json.dumps(analyze(f)))
