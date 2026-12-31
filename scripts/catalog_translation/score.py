"""Independent title-core veto. Fixed model, threshold and single-text inference."""
from pathlib import Path
import re, json, hashlib, subprocess, sys
from frozen_encoder import Encoder

MODEL='Xenova/paraphrase-multilingual-MiniLM-L12-v2'
PIN='2c4055b12046f11709e9df2c122e59ffbdc2f900'
THRESHOLD=0.55
# A size, color or stock identifier must not provide product identity.
# These are cross-category option labels already normalized by the bridge.
COLOR=re.compile(r'(?<![a-z])(?:black|white|red|blue|purple|pink|green|transparent)(?![a-z])',re.I)
MEASUREMENT=re.compile(r'(?<![a-z])\d+(?:[.,]\d+)?\s*[-‐]?\s*(?:mm|cm|km|mg|kg|ml|oz|lb|inch|ft|gb|tb|mah|khz|hz|kw|w|v|l|g|m|pack|pcs?|count|ct|%)(?![a-z])',re.I)
MODEL_CODE=re.compile(r'^(.{1,64}?)\s+([A-Za-z]{1,12}-?\d+[A-Za-z0-9]*)\s+(.+)$')
def strip(text):
    text=COLOR.sub(' ',text)
    text=MEASUREMENT.sub(' ',text)
    return ' '.join(text.strip(' .·:|-/').split()).lower()
def cores(r):
    x,y=r['clean_en'],r['clean_native']
    a,b=MODEL_CODE.match(x),MODEL_CODE.match(y)
    if a and b and r['brand'] and a[1].casefold()==r['brand'].casefold() and a[2]==b[2]:
        x,y=a[3],b[3]
    if '·' in x and '·' in y:
        x,y=x.split('·',1)[0],y.split('·',1)[0]
    return strip(x),strip(y)
def sha(txt):return hashlib.sha256(txt.encode('utf-8')).hexdigest()
def main():
    if len(sys.argv)!=4:
        raise SystemExit('Expected local model directory, canonical.json and translations.json')
    prepared=subprocess.run(['node',str(Path(__file__).with_name('pairs.cjs')),*sys.argv[2:]],
                            check=True,stdout=subprocess.PIPE)
    data=json.loads(prepared.stdout)
    e=Encoder(Path(sys.argv[1]))
    # Quantized model activation scales can change with neighbors in a batch.
    # Encode each distinct phrase alone. Removing a record cannot move a score.
    vectors={}
    def embed(s):
        if s not in vectors:
            vectors[s]=e.embed([s])[0]
        return vectors[s]
    def score(r):
        x,y=cores(r)
        ok=bool(x and y and any(c.isalpha() for c in x) and any(c.isalpha() for c in y))
        if not ok: return -1.0
        return float(embed(x)@embed(y))
    def decision(r):
        s=score(r)
        result={k:r[k] for k in ['sku_key','locale','canonical_digest']}
        result.update(native_title_sha256=sha(r['native_title']),score=s,category='unknown')
        result['pass']=bool(s>=THRESHOLD)
        return result
    # Scores are inputs to independent review only. Never issue an approval.
    print(json.dumps({'model_revision':PIN,'rows':list(map(decision,data))},allow_nan=False))

if __name__=='__main__':
    main()
