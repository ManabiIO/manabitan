# SPDX-License-Identifier: GPL-3.0-or-later
"""Real upstream acceptance archives plus clearly named adversarial custom fixtures."""
import base64,binascii,hashlib,json,pathlib,struct,sys,urllib.request,zipfile,zlib
root=pathlib.Path(sys.argv[1]);root.mkdir(parents=True,exist_ok=True)
url='https://github.com/stephenmk/stephenmk.github.io/releases/download/2026.08.11.0/jitendex-yomitan.zip'
p=root/'jitendex-yomitan.zip'
if not p.exists():
    try:
        with urllib.request.urlopen(url,timeout=120) as response,p.open('wb') as output:
            count=0
            while chunk:=response.read(262144):
                count+=len(chunk)
                if count>38698313:raise ValueError('Jitendex fixture exceeds verified size')
                output.write(chunk)
    except BaseException:
        p.unlink(missing_ok=True);raise
raw=p.read_bytes();assert len(raw)==38698313
assert hashlib.sha256(raw).hexdigest()=='8364e69e7bd0881c42011e96af921a7399d7fe06e2bf4fff4da6d18affff74fc'
with zipfile.ZipFile(p) as z:
    rows=sum(len(json.loads(z.read(n))) for n in z.namelist() if n.startswith('term_bank_') and n.endswith('.json'))
(root/'jitendex.json').write_text(json.dumps({'termRows':rows,'source':url}))
def write(name,title,banks,media=None):
    with zipfile.ZipFile(root/name,'w',zipfile.ZIP_DEFLATED) as z:
        z.writestr('index.json',json.dumps({'title':title,'revision':'1','format':3,'sequenced':True}))
        for i,bank in enumerate(banks):z.writestr(f'term_bank_{i+1}.json',json.dumps(bank,ensure_ascii=False))
        for n,v in (media or {}).items():z.writestr(n,v)
write('web-glossary.zip','Web Glossary',[[
    ['猫','ねこ','','',20,['domestic house cat companion'],1,''],
    ['学校','がっこう','','',15,['school educational institution'],2,''],
    ['家','いえ','','',10,[{'type':'structured-content','content':[
        {'tag':'span','content':'house or home'},
        {'type':'image','path':'ignored.png','title':'home diagram','description':'residential building'}]}],3,''],
]],None)
for length in (256,257):
    write(f'web-title-{length}.zip','𠮷'*length,[[['辞書検査','じしょけんさ','','',0,[' '*320+'Unicode fixture'],1,'']]])
write('web-interrupted.zip','Web Interrupted',(
    [[f'中断検査{bank*2000+i}','ちゅうだんけんさ','','',0,[f'Interrupted import fixture {bank*2000+i} '+('文書。'*80)],bank*2000+i,''] for i in range(2000)]
    for bank in range(80)))
# Keep this successful-import fixture valid for the stricter worker decoder.
# The previous IDAT checksum was invalid even though DOM Image accepted it.
png=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=')
assert png[:8]==b'\x89PNG\r\n\x1a\n'
offset=8
while offset<len(png):
    size=int.from_bytes(png[offset:offset+4],'big')
    end=offset+8+size
    assert end+4<=len(png),'Truncated PNG fixture chunk'
    assert binascii.crc32(png[offset+4:end])==int.from_bytes(png[end:end+4],'big'),'Invalid PNG fixture checksum'
    offset=end+4
assert offset==len(png)
# Two opaque grayscale frames exercise the APNG path through import and Reader.
def png_chunk(kind,data):
    return struct.pack('>I',len(data))+kind+data+struct.pack('>I',binascii.crc32(kind+data))
def frame_control(sequence):
    return png_chunk(b'fcTL',struct.pack('>IIIIIHHBB',sequence,1,1,0,0,1,2,0,0))
apng=b''.join([
    png[:8],png_chunk(b'IHDR',struct.pack('>IIBBBBB',1,1,8,0,0,0,0)),
    png_chunk(b'acTL',struct.pack('>II',2,0)),
    frame_control(0),png_chunk(b'IDAT',zlib.compress(b'\0\xff')),
    frame_control(1),png_chunk(b'fdAT',struct.pack('>I',2)+zlib.compress(b'\0\0')),
    png_chunk(b'IEND',b''),
])
write('web-media.zip','Web Media',[[
    ['動画検査','どうがけんさ','','',0,[{'type':'image','path':'pixel.apng','width':24,'height':24,'description':'Animation <1> & caption'}],2,''],
    ['画像検査','がぞうけんさ','','',0,[
    '<img onerror=window.__dictionaryExecuted=true>',
    {'type':'structured-content','content':[
        {'tag':'span','style':{'background':'url(http://127.0.0.1:4180/dictionary-probe)'},'content':'安全な本文'},
        {'tag':'img','path':'pixel.png','width':1,'height':1},
        {'tag':'a','href':'javascript:alert(1)','content':'危険なリンク'},
        {'tag':'a','href':'?query=学校','content':'学校を見る'}]}],1,'']]],{'pixel.png':png,'pixel.apng':apng})
