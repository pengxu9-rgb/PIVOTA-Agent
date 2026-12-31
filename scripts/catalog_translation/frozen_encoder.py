"""CPU-only offline title pair encoder. No remote service."""
import hashlib
from pathlib import Path
import numpy as np
import onnxruntime as ort
import tokenizers
ort.disable_telemetry_events()
pins={'onnx/model_quantized.onnx':'66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc','tokenizer.json':'b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441'}
def digest(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()
class Encoder:
    def __init__(self,path):
        for f,sha in pins.items():
            if digest(path/f)!=sha: raise ValueError('unexpected model artifact')
        self.tok=tokenizers.Tokenizer.from_file(str(path/'tokenizer.json')).compile()
        opt=ort.SessionOptions()
        opt.intra_op_num_threads=4
        opt.inter_op_num_threads=1
        self.s=ort.InferenceSession(str(path/'onnx/model_quantized.onnx'),opt,providers=['CPUExecutionProvider'])
    def embed(self,texts):
        vectors=[]
        for j in range(0,len(texts),48):
            enc=self.tok.encode_batch(texts[j:j+48])
            ids=np.array([e.ids for e in enc],dtype=np.int64)
            mask=np.array([e.attention_mask for e in enc],dtype=np.int64)
            if ids.shape[1]>128 or mask.sum(1).min()<=2: raise ValueError('bad text length')
            h=self.s.run(None,{'input_ids':ids,'attention_mask':mask,'token_type_ids':np.zeros_like(ids)})[0]
            m=mask[:,:,None].astype(np.float32)
            z=(h*m).sum(axis=1)/m.sum(axis=1)
            z/=np.linalg.norm(z,axis=1,keepdims=True)
            if not np.isfinite(z).all(): raise ValueError('undefined vector')
            vectors.append(z)
        return np.concatenate(vectors).astype('<f4')
