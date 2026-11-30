/* =====================================================================
   PONTO POR RECONHECIMENTO FACIAL — modo QUIOSQUE (tablet fixo na loja)
   ---------------------------------------------------------------------
   • O tablet fica logado como administrador, com a câmera aberta.
   • O sistema reconhece quem está na frente (1 para N), pede uma prova de
     vida (virar o rosto e voltar) e deixa a pessoa escolher a batida.
   • Só o "código numérico" do rosto (128 números) é guardado — nunca a foto.
   • Tudo roda no navegador, com a biblioteca face-api.js hospedada no
     próprio site (sem enviar imagens a terceiros).

   Dados:
     stores/{loja}/pontoFaces/{uid}     rostos cadastrados (somente admin)
     stores/{loja}/pontoConfig/facial   configuração (rigor, prova de vida…)
     stores/{loja}/ponto/{uid}_{data}   mesma coleção do ponto de sempre;
                                        cada marcação ganha  metodo / dist.

   ATENÇÃO: é um controle interno. A conferência acontece no navegador e,
   por isso, não substitui ponto homologado para fins legais.
   ===================================================================== */
(function(){
  "use strict";

  const DEFAULTS = { ativo:false, limiar:0.50, provaDeVida:"virar", permitirManual:true, exigirFacial:false };
  const MIN_FACE = 0.20;       // largura mínima do rosto (fração do vídeo): ignora quem está longe
  const FRAMES_ESTAVEIS = 3;   // quadros seguidos reconhecendo a mesma pessoa
  const MARGEM = 0.04;         // diferença mínima p/ o 2º colocado (evita sósia/ambiguidade)
  const COOLDOWN_MS = 20000;   // não aceita a mesma pessoa de novo logo após bater
  const VIDA_TIMEOUT_MS = 12000;
  const CONFIRMAR_TIMEOUT_MS = 20000;
  const PRONTO_MS = 4000;
  const INTERVALO_MS = 220;
  const TIPOS = {
    entrada:   { rot:"Entrada",   ico:"🟢" },
    intervalo: { rot:"Intervalo", ico:"☕" },
    retorno:   { rot:"Retorno",   ico:"🔄" },
    saida:     { rot:"Saída",     ico:"🔴" }
  };

  /* ===================== FUNÇÕES PURAS (testáveis) ===================== */
  function dist(a, b){
    let s = 0;
    for(let i = 0; i < a.length; i++){ const d = a[i] - b[i]; s += d * d; }
    return Math.sqrt(s);
  }
  function melhorDistancia(desc, pessoa){
    let m = Infinity;
    for(const s of (pessoa.samples || [])){ const d = dist(desc, s.v); if(d < m) m = d; }
    return m;
  }
  // Quem é esta pessoa? Só responde se estiver perto o bastante E claramente
  // mais perto de UMA pessoa do que de qualquer outra.
  function identificar(desc, galeria, limiar, margem){
    if(!desc || !galeria || !galeria.length) return { ok:false, motivo:"vazio" };
    const m = (margem == null) ? MARGEM : margem;
    const ds = galeria.map(p => ({ p, d: melhorDistancia(desc, p) })).sort((a, b) => a.d - b.d);
    const best = ds[0], second = ds[1];
    if(!(best.d <= limiar)) return { ok:false, motivo:"desconhecido", dist:best.d };
    if(second && (second.d - best.d) < m) return { ok:false, motivo:"ambiguo", dist:best.d };
    return { ok:true, pessoa:best.p, dist:best.d };
  }
  // Giro do rosto: 0,5 = de frente. Usa a ponta do nariz (30) entre as bordas do rosto (0 e 16).
  function giro(pts){
    if(!pts || pts.length < 31) return null;
    const l = pts[0], r = pts[16], n = pts[30];
    const w = r.x - l.x;
    if(!(w > 0)) return null;
    return (n.x - l.x) / w;
  }
  // Prova de vida: virar o rosto para um lado (qualquer) e voltar para a frente.
  function criarVida(){
    let virou = false, voltou = false;
    return {
      push(y){
        if(y == null) return false;
        const dev = Math.abs(y - 0.5);
        if(!virou){ if(dev >= 0.13) virou = true; }
        else if(dev <= 0.10) voltou = true;
        return virou && voltou;
      },
      ok(){ return virou && voltou; },
      virou(){ return virou; }
    };
  }
  function criarEstavel(n){
    let uid = null, c = 0;
    return {
      push(id){
        if(id && id === uid) c++;
        else { uid = id || null; c = id ? 1 : 0; }
        return c >= n ? uid : null;
      },
      reset(){ uid = null; c = 0; }
    };
  }
  // Quais batidas fazem sentido agora? (mesmas regras de ordem do ponto normal)
  function opcoesDeBatida(reg){
    const m = (reg && reg.marcacoes) || {};
    if(!m.entrada) return ["entrada"];
    const o = [];
    if(!m.intervalo) o.push("intervalo");
    else if(!m.retorno) o.push("retorno");
    if(!m.saida && (!m.intervalo || m.retorno)) o.push("saida");
    return o;
  }
  function validarBatida(reg, tipo){
    const m = (reg && reg.marcacoes) || {};
    if(!TIPOS[tipo]) return "Tipo de batida inválido.";
    if(m[tipo]) return "Já registrou " + TIPOS[tipo].rot + " hoje.";
    if(m.saida) return "Jornada já finalizada.";
    if(tipo === "intervalo" && !m.entrada) return "Bata a Entrada primeiro.";
    if(tipo === "retorno" && !m.intervalo) return "É preciso registrar o Intervalo antes do Retorno.";
    if(tipo === "saida" && !m.entrada) return "Bata a Entrada primeiro.";
    if(tipo === "saida" && m.intervalo && !m.retorno) return "Registre o Retorno antes da Saída.";
    return null;
  }
  function arred(desc){ return Array.from(desc, x => Math.round(x * 10000) / 10000); }
  function esc(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c])); }

  /* ============================== ESTADO ============================== */
  let B = null;            // ponte com o ponto.html (firestore, loja, usuário…)
  let CFG = Object.assign({}, DEFAULTS);
  let cfgStatus = "carregando"; // Bloqueia registro web até carregar política da loja.

  let GALERIA = [];        // [{uid, nome, samples:[{v:[..]}]}]
  let libPromise = null;
  const K = { rodando:false, estado:"parado", video:null, stream:null, timer:null, estavel:null, liv:null,
              cand:null, desde:0, desconhecidos:0, ultimoRosto:0, recente:{}, wake:null, tPronto:null, tConfirmar:null, vw:640, manual:false };

  const refCfg   = () => B.fs.doc(B.db, "stores", B.STORE_ID, "pontoConfig", "facial");
  const refFaces = () => B.fs.collection(B.db, "stores", B.STORE_ID, "pontoFaces");

  function erroRegras(e){
    if(e && (e.code === "permission-denied" || /permission/i.test(String(e.message || "")))){
      return "Sem permissão para acessar os rostos. As Regras do Firestore precisam liberar a coleção “pontoFaces” para administradores (veja as instruções de instalação).";
    }
    return (B && B.msgErro) ? B.msgErro(e, "acessar o reconhecimento facial") : String(e && e.message || e);
  }

  /* ===================== BIBLIOTECA E CÂMERA ===================== */
  function carregarLib(){
    if(libPromise) return libPromise;
    libPromise = new Promise((resolve, reject) => {
      const iniciar = async () => {
        try{
          const fa = window.faceapi;
          try{ await fa.tf.setBackend("webgl"); }catch(e){ try{ await fa.tf.setBackend("cpu"); }catch(e2){} }
          await fa.tf.ready();
          await fa.nets.tinyFaceDetector.loadFromUri("./");
          await fa.nets.faceLandmark68TinyNet.loadFromUri("./");
          await fa.nets.faceRecognitionNet.loadFromUri("./");
          resolve(fa);
        }catch(e){ libPromise = null; reject(e); }
      };
      if(window.faceapi){ iniciar(); return; }
      const s = document.createElement("script");
      s.src = "./face-api.js?v=1";
      s.onload = iniciar;
      s.onerror = () => { libPromise = null; reject(new Error("Não foi possível carregar o reconhecimento facial (arquivo face-api.js).")); };
      document.head.appendChild(s);
    });
    return libPromise;
  }

  async function abrirCamera(video){
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
      throw new Error("Câmera indisponível neste navegador. Abra o ONDIS por HTTPS e confira as permissões da câmera.");
    }
    if(!video || !video.isConnected) throw new Error("Elemento de vídeo não encontrado. Reabra o registro facial.");
    let stream = null;
    try{
      stream = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:"user", width:{ ideal:640 }, height:{ ideal:480 } }, audio:false });
      if(!stream.getVideoTracks().length) throw new Error("Nenhuma faixa de vídeo foi disponibilizada pela câmera.");
      video.setAttribute("playsinline", "");
      video.autoplay = true;
      video.muted = true;
      video.srcObject = stream;
      // Não ignorar falha de play(): permissões podem existir sem vídeo reproduzível.
      await Promise.race([
        video.play(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("A câmera não iniciou a reprodução. Feche aplicativos que usam a câmera e tente novamente.")), 8000))
      ]);
      if(!video.videoWidth || !video.videoHeight){
        await Promise.race([
          new Promise(resolve => video.addEventListener("loadeddata", resolve, { once:true })),
          new Promise((_, reject) => setTimeout(() => reject(new Error("A câmera abriu, mas não enviou imagens. Verifique o dispositivo selecionado no navegador.")), 6000))
        ]);
      }
      return stream;
    }catch(e){
      if(stream) stream.getTracks().forEach(track => { try{ track.stop(); }catch(_){} });
      if(video) video.srcObject = null;
      throw e;
    }
  }
  function fecharCamera(){
    if(K.stream){ K.stream.getTracks().forEach(t => { try{ t.stop(); }catch(e){} }); K.stream = null; }
    if(K.video){ try{ K.video.srcObject = null; }catch(e){} }
  }
  async function manterTelaLigada(){
    try{ if(navigator.wakeLock){ K.wake = await navigator.wakeLock.request("screen"); } }catch(e){}
  }
  function opcoesDetector(){ return new window.faceapi.TinyFaceDetectorOptions({ inputSize:320, scoreThreshold:0.5 }); }

  async function detectar(video, comDescritor){
    const fa = window.faceapi;
    let t = fa.detectAllFaces(video, opcoesDetector()).withFaceLandmarks(true);
    const res = comDescritor ? await t.withFaceDescriptors() : await t;
    return res.map(r => ({
      box: r.detection.box, score: r.detection.score,
      pts: (r.landmarks && r.landmarks.positions) || [],
      descriptor: r.descriptor || null
    }));
  }

  /* ===================== GRAVAÇÃO DA BATIDA ===================== */
  // Uma transação evita sobrescrever marcações feitas por outro dispositivo simultaneamente.
  async function registrarBatida(pessoa, tipo, extra){
    if(!B || !B.fs || !B.fs.runTransaction) return { ok:false, msg:"Módulo de gravação indisponível." };
    const hoje = B.hojeStr(), id = pessoa.uid + "_" + hoje;
    const ref = B.fs.doc(B.pontoRef, id);
    try{
      const resultado = await B.fs.runTransaction(B.db, async transaction => {
        const snap = await transaction.get(ref);
        const reg = snap.exists() ? snap.data() : {};
        const marcacoes = Object.assign({}, reg.marcacoes || {});
        const erro = validarBatida({ marcacoes }, tipo);
        if(erro){ const e = new Error(erro); e.isFlow=true; throw e; }
        const agora = new Date();
        const marc = { hora:B.hhmm(agora), ts:agora.getTime(), loc:B.getLoc ? B.getLoc() : null };
        Object.assign(marc, extra || {});
        marcacoes[tipo] = marc;
        transaction.set(ref, Object.assign({}, reg, {
          id, uid:pessoa.uid, nome:reg.nome || pessoa.nome, data:hoje,
          storeId:B.STORE_ID, marcacoes, atualizadoEm:agora.toISOString()
        }));
        return { ok:true, hora:marc.hora };
      });
      return resultado;
    }catch(e){
      return { ok:false, msg:e.isFlow ? e.message : (B.msgErro ? B.msgErro(e,"registrar o ponto") : "Falha ao registrar.") };
    }
  }

  /* ===================== QUIOSQUE: INTERFACE ===================== */
  function injetarEstilo(){
    if(document.getElementById("pfStyle")) return;
    const st = document.createElement("style");
    st.id = "pfStyle";
    st.textContent = `
    #pfQuiosque{position:fixed;inset:0;z-index:2147483000;background:#0b0e13;color:#fff;display:flex;flex-direction:column;font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif}
    #pfQuiosque .pfTop{display:flex;justify-content:space-between;align-items:center;padding:14px 22px;border-bottom:1px solid rgba(255,255,255,.08)}
    #pfQuiosque .pfLoja{font-weight:800;font-size:18px;opacity:.92}
    #pfQuiosque .pfRelogio{font-size:34px;font-weight:900;letter-spacing:.02em}
    #pfQuiosque .pfCorpo{flex:1;display:flex;align-items:center;justify-content:center;gap:30px;padding:20px;flex-wrap:wrap}
    #pfQuiosque .pfCam{position:relative;width:min(46vw,460px);aspect-ratio:4/3;border-radius:22px;overflow:hidden;background:#000;border:2px solid rgba(255,255,255,.12);box-shadow:0 20px 60px rgba(0,0,0,.5)}
    #pfQuiosque .pfCam video{display:block!important;position:absolute;inset:0;width:100%!important;height:100%!important;object-fit:cover;transform:scaleX(-1);visibility:visible!important;opacity:1!important}
    #pfQuiosque .pfOval{position:absolute;inset:10% 22%;border:3px dashed rgba(255,255,255,.35);border-radius:50%;pointer-events:none}
    #pfQuiosque.ok .pfOval{border-color:#19c37d;border-style:solid}
    #pfQuiosque .pfPainel{width:min(90vw,460px);display:flex;flex-direction:column;gap:14px;align-items:stretch}
    #pfQuiosque .pfMsg{font-size:30px;font-weight:900;line-height:1.15}
    #pfQuiosque .pfSub{font-size:16px;opacity:.75;line-height:1.4;min-height:22px}
    #pfQuiosque .pfAcoes{display:flex;flex-direction:column;gap:10px}
    #pfQuiosque button{font:inherit;cursor:pointer;border:0;border-radius:16px;padding:18px 20px;font-size:20px;font-weight:800;color:#fff;background:rgba(255,255,255,.12)}
    #pfQuiosque button.pri{background:linear-gradient(180deg,#f82034,#cf1226)}
    #pfQuiosque button.verde{background:linear-gradient(180deg,#19c37d,#0e9660)}
    #pfQuiosque button.peq{padding:10px 14px;font-size:14px;font-weight:700;background:rgba(255,255,255,.08)}
    #pfQuiosque .pfRodape{display:flex;justify-content:space-between;align-items:center;padding:12px 22px;border-top:1px solid rgba(255,255,255,.08);gap:10px;flex-wrap:wrap}
    #pfQuiosque .pfGrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;max-height:46vh;overflow:auto}
    #pfQuiosque .pfGrid button{font-size:16px;padding:14px 10px}
    #pfQuiosque.erro .pfMsg{color:#ff8a94}
    `;
    document.head.appendChild(st);
  }

  function elQ(id){ return document.getElementById(id); }
  function setMsg(msg, sub, erro){
    const m = elQ("pfMsg"), s = elQ("pfSub"), q = elQ("pfQuiosque");
    if(m) m.textContent = msg || "";
    if(s) s.textContent = sub || "";
    if(q) q.classList.toggle("erro", !!erro);
  }
  function setAcoes(html){ const a = elQ("pfAcoes"); if(a) a.innerHTML = html || ""; }
  function setOk(on){ const q = elQ("pfQuiosque"); if(q) q.classList.toggle("ok", !!on); }
  function tickRelogio(){
    const r = elQ("pfRelogio"); if(!r) return;
    const d = new Date(); r.textContent = B.hhmm(d);
  }

  function montarQuiosque(){
    injetarEstilo();
    let q = elQ("pfQuiosque");
    if(q) q.remove();
    q = document.createElement("div");
    q.id = "pfQuiosque";
    q.innerHTML = `
      <div class="pfTop"><div class="pfLoja">${esc(B.LOJA_NOME || "ONDIS")} · Ponto</div><div class="pfRelogio" id="pfRelogio">--:--</div></div>
      <div class="pfCorpo">
        <div class="pfCam"><video id="pfVideo" autoplay playsinline muted></video><div class="pfOval"></div></div>
        <div class="pfPainel"><div class="pfMsg" id="pfMsg">Preparando…</div><div class="pfSub" id="pfSub"></div><div class="pfAcoes" id="pfAcoes"></div></div>
      </div>
      <div class="pfRodape">
        <button class="peq" id="pfSair">✕ Sair do quiosque</button>
        <button class="peq" id="pfManualBtn" style="display:none">Não consegui — registrar manualmente</button>
      </div>`;
    document.body.appendChild(q);
    K.video = elQ("pfVideo");
    elQ("pfSair").onclick = () => fecharQuiosque();
    elQ("pfManualBtn").onclick = () => abrirManual();
    document.addEventListener("visibilitychange", onVisibilidade);
    return q;
  }
  function onVisibilidade(){
    if(document.visibilityState === "visible" && K.rodando && !K.wake) manterTelaLigada();
  }

  function mostrarManualSeNecessario(){
    const b = elQ("pfManualBtn");
    if(b) b.style.display = (CFG.permitirManual && !CFG.exigirFacial && GALERIA.length) ? "inline-block" : "none";
  }

  function irParaProcurando(msg, sub, erro){
    clearTimeout(K.tPronto); clearTimeout(K.tConfirmar);
    K.estado = "procurando"; K.cand = null; K.manual = false;
    K.estavel.reset(); K.liv = null; K.desconhecidos = 0;
    setOk(false); setAcoes("");
    setMsg(msg || "Olhe para a câmera", sub || "Fique de frente, com o rosto dentro do círculo.", erro);
  }

  function opcoesHtml(pessoa, reg, manual){
    const ops = opcoesDeBatida(reg);
    if(!ops.length){
      return `<div class="pfSub">Você já finalizou o dia.</div><button id="pfVoltar">OK</button>`;
    }
    return ops.map((t, i) => `<button class="${i === 0 ? "pri" : ""}" data-t="${t}">${TIPOS[t].ico} Registrar ${TIPOS[t].rot}</button>`).join("") +
           `<button class="peq" id="pfCancelar">Cancelar</button>`;
  }

  function irParaConfirmar(pessoa, dist, manual){
    K.estado = "confirmar"; K.cand = { pessoa, dist, manual:!!manual };
    clearTimeout(K.tConfirmar);
    const id = pessoa.uid + "_" + B.hojeStr();
    const reg = B.getPontos().find(p => p.id === id) || { marcacoes:{} };
    setOk(true);
    setMsg("Olá, " + (pessoa.nome || "").split(" ")[0] + "!", manual ? "Registro manual — ficará marcado para conferência." : "O que você quer registrar?");
    setAcoes(opcoesHtml(pessoa, reg, manual));
    const a = elQ("pfAcoes");
    a.querySelectorAll("button[data-t]").forEach(b => b.onclick = () => salvar(b.getAttribute("data-t")));
    const c = elQ("pfCancelar"); if(c) c.onclick = () => irParaProcurando();
    const v = elQ("pfVoltar"); if(v) v.onclick = () => irParaProcurando();
    K.tConfirmar = setTimeout(() => { if(K.estado === "confirmar") irParaProcurando(); }, CONFIRMAR_TIMEOUT_MS);
  }

  async function salvar(tipo){
    if(K.estado !== "confirmar" || !K.cand) return;
    const { pessoa, dist: d, manual } = K.cand;
    clearTimeout(K.tConfirmar);
    K.estado = "salvando"; setAcoes(""); setMsg("Registrando…", "");
    const extra = manual ? { metodo:"manual-quiosque", conferir:true } : { metodo:"facial", dist: Math.round(d * 1000) / 1000 };
    const r = await registrarBatida(pessoa, tipo, extra);
    if(r.ok){
      K.recente[pessoa.uid] = Date.now();
      K.estado = "pronto";
      setOk(true);
      setMsg("✅ " + TIPOS[tipo].rot + " registrada às " + r.hora, "Bom trabalho, " + (pessoa.nome || "").split(" ")[0] + "!");
      setAcoes("");
      K.tPronto = setTimeout(() => irParaProcurando(), PRONTO_MS);
    } else {
      K.estado = "pronto";
      setMsg("Não foi possível registrar", r.msg, true);
      K.tPronto = setTimeout(() => irParaProcurando(), PRONTO_MS + 2000);
    }
    return r;
  }

  function abrirManual(){
    if(!CFG.permitirManual || CFG.exigirFacial) return;
    clearTimeout(K.tPronto); clearTimeout(K.tConfirmar);
    K.estado = "manual"; K.manual = true; setOk(false);
    setMsg("Quem é você?", "Escolha seu nome. O registro ficará marcado ⚠️ para o administrador conferir.");
    const lista = GALERIA.slice().sort((a, b) => (a.nome || "").localeCompare(b.nome || ""));
    setAcoes(`<div class="pfGrid">${lista.map(p => `<button data-u="${esc(p.uid)}">${esc(p.nome || p.uid)}</button>`).join("")}</div><button class="peq" id="pfCancelar">Voltar</button>`);
    elQ("pfAcoes").querySelectorAll("button[data-u]").forEach(b => b.onclick = () => {
      const p = GALERIA.find(x => x.uid === b.getAttribute("data-u"));
      if(p) irParaConfirmar(p, 0, true);
    });
    const c = elQ("pfCancelar"); if(c) c.onclick = () => irParaProcurando();
  }

  // Recebe os rostos detectados num quadro e decide o que fazer (máquina de estados).
  function aoQuadro(dets, agora){
    agora = agora || Date.now();
    const vw = K.vw || 640;
    const rostos = (dets || []).filter(d => d.box && d.box.width >= vw * MIN_FACE).sort((a, b) => b.box.width - a.box.width);

    if(K.estado === "procurando"){
      if(!rostos.length){ K.estavel.reset(); K.desconhecidos = 0; setOk(false); setMsg("Olhe para a câmera", "Fique de frente, com o rosto dentro do círculo."); return; }
      if(rostos.length > 1 && rostos[1].box.width >= rostos[0].box.width * 0.7){
        K.estavel.reset(); setMsg("Uma pessoa por vez", "Aproxime-se sozinho(a) da câmera."); return;
      }
      const f = rostos[0];
      const r = identificar(f.descriptor, GALERIA, CFG.limiar);
      if(!r.ok){
        K.estavel.reset(); K.desconhecidos++;
        if(K.desconhecidos >= 10){ setMsg("Não reconheci seu rosto", CFG.permitirManual && !CFG.exigirFacial ? "Fique de frente e com boa luz. Se continuar, use o suporte manual." : "Fique de frente, melhore a luz ou procure o administrador.", true); }
        else setMsg("Reconhecendo…", "");
        return;
      }
      K.desconhecidos = 0;
      const uid = r.pessoa.uid;
      if(K.estavel.push(uid)){
        const ult = K.recente[uid];
        if(ult != null && (agora - ult) < COOLDOWN_MS){ setMsg("Você acabou de registrar", "Aguarde alguns segundos.", false); K.estavel.reset(); return; }
        K.cand = { pessoa:r.pessoa, dist:r.dist };
        if(CFG.provaDeVida === "virar"){
          K.estado = "vida"; K.liv = criarVida(); K.desde = agora; K.ultimoRosto = agora; setOk(true);
          setMsg("Olá, " + (r.pessoa.nome || "").split(" ")[0] + "!", "Vire o rosto para um lado e volte a olhar de frente.");
        } else {
          irParaConfirmar(r.pessoa, r.dist, false);
        }
      } else setMsg("Reconhecendo…", "");
      return;
    }

    if(K.estado === "vida"){
      if(agora - K.desde > VIDA_TIMEOUT_MS){ irParaProcurando("Não consegui confirmar", "Tente de novo: vire o rosto para um lado e volte.", true); return; }
      if(!rostos.length){
        if(agora - K.ultimoRosto > 2500) irParaProcurando("Perdi você de vista", "Fique na frente da câmera e tente de novo.", true);
        return;
      }
      K.ultimoRosto = agora;
      const f = rostos[0];
      const feito = K.liv.push(giro(f.pts));
      if(!feito){ setMsg(K.liv.virou() ? "Agora volte a olhar de frente" : "Vire o rosto para um lado", ""); return; }
      // voltou de frente: confere de novo quem é, no mesmo quadro
      const r = identificar(f.descriptor, GALERIA, CFG.limiar);
      if(r.ok && r.pessoa.uid === K.cand.pessoa.uid){ irParaConfirmar(r.pessoa, r.dist, false); }
      else irParaProcurando("Não consegui confirmar sua identidade", "Tente de novo.", true);
    }
  }

  async function laco(){
    if(!K.rodando) return;
    const t0 = Date.now();
    try{
      if((K.estado === "procurando" || K.estado === "vida") && K.video && K.video.readyState >= 2){
        K.vw = K.video.videoWidth || 640;
        const dets = await detectar(K.video, true);
        if(K.rodando) aoQuadro(dets, Date.now());
      }
    }catch(e){ console.error("Reconhecimento:", e); }
    tickRelogio();
    if(K.rodando) K.timer = setTimeout(laco, Math.max(30, INTERVALO_MS - (Date.now() - t0)));
  }

  async function abrirQuiosque(){
    if(!B || !B.isAdmin){ alert("Só administradores podem abrir o quiosque."); return; }
    if(!CFG.ativo){ alert("Ative o reconhecimento facial na configuração antes de abrir o quiosque."); return; }
    // Reabrir encerra a sessão anterior para evitar duas câmeras concorrentes.
    if(elQ("pfQuiosque")) fecharQuiosque();
    montarQuiosque();
    K.rodando = true; K.estavel = criarEstavel(FRAMES_ESTAVEIS); K.recente = {};
    tickRelogio();
    setMsg("Iniciando a câmera…", "Autorize o acesso quando o navegador solicitar.");
    const retry = () => {
      setAcoes('<button id="pfTentar" class="pri">Tentar de novo</button>');
      const t = elQ("pfTentar"); if(t) t.onclick = () => { fecharQuiosque(); abrirQuiosque(); };
    };
    try{
      K.stream = await abrirCamera(K.video);
      setMsg("Câmera ligada", "Carregando a lista de rostos cadastrados…");
    }catch(e){
      console.error("Falha ao iniciar câmera do ponto:", e);
      K.estado = "erro-camera";
      const nome = e && e.name;
      const msg = nome === "NotAllowedError" || nome === "SecurityError"
        ? "Permita a câmera nas configurações do navegador. O site deve estar aberto por HTTPS."
        : nome === "NotFoundError" || nome === "DevicesNotFoundError"
        ? "Nenhuma câmera foi encontrada neste dispositivo."
        : nome === "NotReadableError" || nome === "TrackStartError"
        ? "A câmera está ocupada por outro aplicativo ou não conseguiu iniciar."
        : (e && e.message) || "Falha desconhecida ao iniciar a câmera.";
      setMsg("A câmera não iniciou", msg, true);
      retry();
      return;
    }
    // Erros de Firestore e dos modelos não devem apagar a imagem da câmera.
    try{
      await carregarGaleria();
    }catch(e){
      console.error("Falha ao carregar rostos cadastrados:", e);
      K.estado = "erro-banco";
      const negado = e && (e.code === "permission-denied" || /missing or insufficient permissions/i.test(String(e.message || "")));
      setMsg("Câmera ligada — cadastro indisponível", negado
        ? "O Firebase negou acesso a stores/{loja}/pontoFaces. Confira a conta administrativa, a loja ativa e as regras publicadas."
        : "Não foi possível carregar os rostos cadastrados: " + ((e && e.message) || "erro desconhecido"), true);
      retry();
      return;
    }
    if(!GALERIA.length){
      K.estado = "sem-cadastro";
      setMsg("Câmera ligada — nenhum rosto cadastrado", "Cadastre os rostos da equipe em Configurações → Reconhecimento facial.", true);
      return;
    }
    setMsg("Câmera ligada", "Preparando o reconhecimento facial…");
    try{
      await carregarLib();
    }catch(e){
      console.error("Falha ao carregar modelos de reconhecimento facial:", e);
      K.estado = "erro-modelos";
      setMsg("Câmera ligada — reconhecimento indisponível", "Confira os arquivos face-api.js e modelos faciais no site. " + ((e && e.message) || ""), true);
      retry();
      return;
    }
    if(!K.rodando || !elQ("pfQuiosque")) return;
    manterTelaLigada();
    mostrarManualSeNecessario();
    irParaProcurando();
    laco();
  }
  function fecharQuiosque(){
    K.rodando = false; K.estado = "parado";
    clearTimeout(K.timer); clearTimeout(K.tPronto); clearTimeout(K.tConfirmar);
    fecharCamera();
    try{ if(K.wake){ K.wake.release(); K.wake = null; } }catch(e){}
    document.removeEventListener("visibilitychange", onVisibilidade);
    const q = elQ("pfQuiosque"); if(q) q.remove();
    if(/[?&]quiosque=1/.test(location.search)){ try{ history.replaceState(null, "", location.pathname); }catch(e){} }
  }

  /* ===================== CADASTRO DE ROSTOS ===================== */
  async function carregarGaleria(){
    const snap = await B.fs.getDocs(refFaces());
    GALERIA = [];
    snap.forEach(d => { const x = d.data(); if(x && Array.isArray(x.samples) && x.samples.length) GALERIA.push({ uid: x.uid || d.id, nome: x.nome || "", samples: x.samples, consentimento: x.consentimento || null }); });
    return GALERIA;
  }
  async function listarPessoas(){
    // usuários com login desta loja + pessoas já cadastradas sem login
    const lojas = B.STORE_ID;
    const out = {};
    try{
      const snap = await B.fs.getDocs(B.fs.collection(B.db, "users"));
      snap.forEach(d => {
        const u = d.data() || {};
        const ids = Array.isArray(u.storeIds) ? u.storeIds : [];
        if((u.storeId === lojas || ids.includes(lojas)) && u.active !== false) out[d.id] = { uid:d.id, nome: u.name || u.email || d.id, login:true };
      });
    }catch(e){ /* sem permissão de listar usuários: segue só com os cadastrados */ }
    GALERIA.forEach(g => { if(!out[g.uid]) out[g.uid] = { uid:g.uid, nome:g.nome, login:false }; });
    return Object.values(out).sort((a, b) => (a.nome || "").localeCompare(b.nome || ""));
  }

  function estiloCadastro(){
    injetarEstilo();
    if(document.getElementById("pfCadStyle")) return;
    const st = document.createElement("style"); st.id = "pfCadStyle";
    st.textContent = `
    #pfCadastro{position:fixed;inset:0;z-index:2147482000;background:rgba(10,14,22,.62);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:16px}
    #pfCadastro .pfBox{background:var(--ondis-surface,#fff);color:var(--ondis-text,#10131a);border:1px solid var(--ondis-line,#e6e8ee);border-radius:18px;width:min(640px,100%);max-height:92vh;overflow:auto;padding:20px;box-shadow:0 30px 80px rgba(0,0,0,.35)}
    #pfCadastro h2{font-size:18px;font-weight:900;margin:0 0 4px}
    #pfCadastro .pfLinha{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid var(--ondis-line,#e6e8ee);border-radius:12px;margin-top:8px}
    #pfCadastro .pfTag{font-size:12px;font-weight:800;padding:3px 9px;border-radius:999px;background:rgba(0,0,0,.06)}
    #pfCadastro .pfTag.ok{background:rgba(7,150,95,.14);color:#07965f}
    #pfCadastro .pfCamC{position:relative;width:100%;aspect-ratio:4/3;background:#000;border-radius:14px;overflow:hidden;margin:10px 0}
    #pfCadastro video{width:100%;height:100%;object-fit:cover;transform:scaleX(-1)}
    #pfCadastro .pfPasso{font-size:16px;font-weight:800;text-align:center;margin:6px 0}
    #pfCadastro .pfBarra{height:8px;background:rgba(0,0,0,.08);border-radius:999px;overflow:hidden}
    #pfCadastro .pfBarra i{display:block;height:100%;width:0;background:var(--ondis-primary,#e4142b);transition:width .25s}
    #pfCadastro .pfRow{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
    #pfCadastro label.pfCons{display:flex;gap:10px;align-items:flex-start;font-size:13px;line-height:1.45;margin-top:10px}
    #pfCadastro label.pfCons input{margin-top:3px;width:18px;height:18px;flex:0 0 auto}
    #pfCadastro .pfCapPreviewState{position:absolute;inset:0;display:grid;place-items:center;padding:25px;background:#10131a;color:#f4f6fb;text-align:center;font-size:14px;line-height:1.5;pointer-events:none}
    #pfCadastro .pfCapPreviewState[hidden]{display:none!important}
    `;
    document.head.appendChild(st);
  }

  async function abrirCadastro(){
    if(!B || !B.isAdmin) return;
    estiloCadastro();
    let w = elQ("pfCadastro"); if(w) w.remove();
    w = document.createElement("div"); w.id = "pfCadastro";
    w.innerHTML = `<div class="pfBox"><div style="display:flex;justify-content:space-between;align-items:center"><h2>👤 Rostos cadastrados</h2><button class="btn" id="pfCadFechar">✕</button></div><div class="hint" style="text-align:left">Carregando…</div></div>`;
    document.body.appendChild(w);
    elQ("pfCadFechar").onclick = () => { pararCaptura(); w.remove(); renderCard(); };
    await renderListaCadastro();
  }

  async function renderListaCadastro(){
    const box = document.querySelector("#pfCadastro .pfBox"); if(!box) return;
    let pessoas = [];
    try{ await carregarGaleria(); pessoas = await listarPessoas(); }
    catch(e){ box.innerHTML = `<div style="display:flex;justify-content:space-between"><h2>👤 Rostos cadastrados</h2><button class="btn" id="pfCadFechar2">✕</button></div><div class="hint" style="text-align:left;color:#b00020">${esc(erroRegras(e))}</div>`; elQ("pfCadFechar2").onclick = () => elQ("pfCadastro").remove(); return; }
    const linhas = pessoas.map(p => {
      const g = GALERIA.find(x => x.uid === p.uid);
      return `<div class="pfLinha"><div><b>${esc(p.nome)}</b> ${p.login ? "" : '<span class="pfTag">sem login</span>'} ${g ? '<span class="pfTag ok">✔ cadastrado</span>' : '<span class="pfTag">sem rosto</span>'}</div>
        <div class="pfRow" style="margin:0"><button class="btn good" data-cad="${esc(p.uid)}">${g ? "Refazer" : "Cadastrar rosto"}</button>${g ? `<button class="btn bad" data-rem="${esc(p.uid)}">Remover</button>` : ""}</div></div>`;
    }).join("");
    box.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><h2>👤 Rostos cadastrados</h2><button class="btn" id="pfCadFechar2">✕</button></div>
      <div class="hint" style="text-align:left;padding:4px 0 6px">Cadastre cada pessoa uma vez. Só um código numérico do rosto é guardado — a foto não.</div>
      ${linhas || '<div class="hint">Nenhuma pessoa encontrada.</div>'}
      <div class="pfLinha"><div style="flex:1"><b>Pessoa sem login</b><div class="hint" style="text-align:left;padding:2px 0 0">Para quem não tem acesso ao sistema.</div></div>
        <div class="pfRow" style="margin:0"><input id="pfNovoNome" placeholder="Nome" style="min-width:140px"/><button class="btn" id="pfNovoBtn">Adicionar</button></div></div>`;
    elQ("pfCadFechar2").onclick = () => { pararCaptura(); elQ("pfCadastro").remove(); renderCard(); };
    box.querySelectorAll("[data-cad]").forEach(b => b.onclick = () => { const p = pessoas.find(x => x.uid === b.getAttribute("data-cad")); if(p) iniciarCaptura(p); });
    box.querySelectorAll("[data-rem]").forEach(b => b.onclick = async () => {
      const p = pessoas.find(x => x.uid === b.getAttribute("data-rem"));
      if(!p || !confirm("Remover o rosto de " + p.nome + "? Essa pessoa não poderá mais bater ponto por reconhecimento.")) return;
      try{ await B.fs.deleteDoc(B.fs.doc(B.db, "stores", B.STORE_ID, "pontoFaces", p.uid)); }catch(e){ alert(erroRegras(e)); }
      await renderListaCadastro();
    });
    elQ("pfNovoBtn").onclick = () => {
      const nome = (elQ("pfNovoNome").value || "").trim();
      if(nome.length < 2){ alert("Digite o nome da pessoa."); return; }
      iniciarCaptura({ uid:"p_" + Date.now().toString(36), nome, login:false });
    };
  }

  const PASSOS = [
    { txt:"Olhe de frente para a câmera",                 giro:false },
    { txt:"Vire levemente o rosto para um lado",          giro:true  },
    { txt:"Vire levemente o rosto para o outro lado",     giro:true  },
    { txt:"Levante um pouco o queixo, olhando para a câmera", giro:false },
    { txt:"Olhe de frente e sorria",                      giro:false }
  ];
  const TEXTO_CONSENTIMENTO = "Autorizo o uso do meu rosto (dado biométrico) exclusivamente para registro de ponto nesta loja, ciente de que posso revogar a autorização e solicitar a exclusão desses dados a qualquer momento.";
  let CAP = null;
  let capturaCameraSeq = 0;

  function erroCameraCadastro(e){
    const nome = (e && e.name) || "";
    if(nome === "NotAllowedError" || nome === "PermissionDeniedError" || nome === "SecurityError")
      return "Permita o acesso à câmera nas configurações deste site e tente novamente.";
    if(nome === "NotFoundError" || nome === "DevicesNotFoundError")
      return "Nenhuma câmera foi encontrada. Confira a conexão e o dispositivo selecionado.";
    if(nome === "NotReadableError" || nome === "TrackStartError")
      return "A câmera está ocupada ou indisponível. Feche outros aplicativos que possam estar usando-a.";
    return (e && e.message) || "Não foi possível iniciar a câmera. Tente novamente.";
  }

  function pararCaptura(){
    capturaCameraSeq++;
    if(CAP){ CAP.ativo = false; clearTimeout(CAP.timer); }
    fecharCamera(); CAP = null;
  }

  function iniciarCaptura(pessoa){
    pararCaptura(); // Nunca reutilizar stream ou captura de outro cadastro.
    const box = document.querySelector("#pfCadastro .pfBox"); if(!box) return;
    box.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><h2>📷 ${esc(pessoa.nome)}</h2><button class="btn" id="pfCapVoltar">← Voltar</button></div>
      <label class="pfCons"><input type="checkbox" id="pfConsent"/><span>${esc(TEXTO_CONSENTIMENTO)}<br><b>Confirmo que a pessoa autorizou.</b></span></label>
      <div class="pfCamC"><video id="pfCapVideo" autoplay playsinline muted></video><div class="pfCapPreviewState" id="pfCapPreviewState">Marque a autorização para ligar a câmera.</div></div>
      <div class="pfBarra"><i id="pfCapBarra"></i></div>
      <div class="pfPasso" id="pfCapPasso" role="status" aria-live="polite">Marque a autorização para começar.</div>
      <div class="pfRow"><button class="btn good" id="pfCapIniciar" disabled>Iniciar captura</button></div>
      <div class="hint" id="pfCapAviso" style="text-align:left" role="alert"></div>`;
    elQ("pfCapVoltar").onclick = async () => { pararCaptura(); await renderListaCadastro(); };
    const cons = elQ("pfConsent"), ini = elQ("pfCapIniciar");
    const video = elQ("pfCapVideo"), passo = elQ("pfCapPasso"), aviso = elQ("pfCapAviso");
    const preview = elQ("pfCapPreviewState");
    cons.onchange = async () => {
      const seq = ++capturaCameraSeq;
      ini.disabled = true;
      aviso.textContent = "";
      if(!cons.checked){
        fecharCamera();
        preview.hidden = false;
        preview.textContent = "Marque a autorização para ligar a câmera.";
        passo.textContent = "Marque a autorização para começar.";
        return;
      }
      passo.textContent = "Abrindo a câmera…";
      preview.hidden = false;
      preview.textContent = "Aguardando a permissão de câmera no navegador…";
      try{
        const stream = await abrirCamera(video);
        if(seq !== capturaCameraSeq || !video.isConnected || !cons.checked){
          stream.getTracks().forEach(t => { try{ t.stop(); }catch(e){} });
          video.srcObject = null;
          return;
        }
        K.stream = stream; K.video = video;
        preview.hidden = true;
        passo.textContent = "Câmera ligada. Clique em Iniciar captura.";
        ini.disabled = false;
      }catch(e){
        if(seq !== capturaCameraSeq) return;
        preview.hidden = false;
        preview.textContent = "Não foi possível iniciar a câmera.";
        passo.textContent = "Câmera indisponível";
        aviso.textContent = erroCameraCadastro(e);
        ini.disabled = true;
      }
    };
    ini.onclick = () => { if(cons.checked && !ini.disabled) capturar(pessoa); };
  }

  async function capturar(pessoa){
    const passo = elQ("pfCapPasso"), barra = elQ("pfCapBarra"), aviso = elQ("pfCapAviso"), ini = elQ("pfCapIniciar");
    const video = elQ("pfCapVideo"), cons = elQ("pfConsent");
    if(!cons.checked || !K.stream || K.video !== video || !K.stream.getVideoTracks().some(t => t.readyState === "live")){
      passo.textContent = "A câmera ainda não está pronta.";
      ini.disabled = true;
      return;
    }
    ini.disabled = true; cons.disabled = true;
    CAP = { ativo:true, timer:null };
    try{
      passo.textContent = "Carregando o reconhecimento facial…";
      await carregarLib();
      if(!CAP || !CAP.ativo || !video.isConnected) return;
    }catch(e){
      passo.textContent = "Falha ao carregar o reconhecimento facial.";
      aviso.textContent = (e && e.message) || "Não foi possível carregar o reconhecimento facial.";
      CAP = null; ini.disabled = false; cons.disabled = false; return;
    }
    const amostras = [];
    let passoAtual = 0, seguidos = 0;
    passo.textContent = PASSOS[0].txt;
    const loop = async () => {
      if(!CAP || !CAP.ativo) return;
      try{
        if(video.readyState >= 2){
          const vw = video.videoWidth || 640;
          const dets = (await detectar(video, true)).filter(d => d.box.width >= vw * MIN_FACE && d.score >= 0.6).sort((a, b) => b.box.width - a.box.width);
          const ps = PASSOS[passoAtual];
          let bom = false;
          if(dets.length === 1 || (dets.length > 1 && dets[1].box.width < dets[0].box.width * 0.6)){
            const f = dets[0]; const g = giro(f.pts);
            bom = ps.giro ? (g != null && Math.abs(g - 0.5) >= 0.07) : true;
            if(bom){ seguidos++; } else seguidos = 0;
            if(seguidos >= 2){
              amostras.push({ v: arred(f.descriptor) }); seguidos = 0; passoAtual++;
              barra.style.width = Math.round((passoAtual / PASSOS.length) * 100) + "%";
              if(passoAtual >= PASSOS.length){ await finalizarCaptura(pessoa, amostras); return; }
              passo.textContent = "✔ Capturado. " + PASSOS[passoAtual].txt;
            }
          } else { seguidos = 0; }
        }
      }catch(e){ console.error(e); }
      if(CAP && CAP.ativo) CAP.timer = setTimeout(loop, 350);
    };
    loop();
  }

  async function finalizarCaptura(pessoa, amostras){
    const passo = elQ("pfCapPasso"), aviso = elQ("pfCapAviso");
    CAP.ativo = false; fecharCamera();
    // 1) todas as capturas precisam ser da mesma pessoa
    const base = amostras[0].v;
    if(amostras.some(a => dist(a.v, base) > 0.6)){
      passo.textContent = ""; aviso.textContent = "As capturas parecem de pessoas diferentes. Tente de novo com só uma pessoa na frente da câmera.";
      CAP = null; const ini = elQ("pfCapIniciar"), cons = elQ("pfConsent");
      if(ini && cons){ ini.disabled = true; cons.disabled = false; cons.checked = false; }
      const preview = elQ("pfCapPreviewState");
      if(preview){ preview.hidden = false; preview.textContent = "Marque a autorização novamente para tentar outra captura."; }
      return;
    }
    // 2) esse rosto já está cadastrado com outro nome?
    try{ await carregarGaleria(); }catch(e){}
    const outros = GALERIA.filter(g => g.uid !== pessoa.uid);
    for(const a of amostras){
      const r = identificar(a.v, outros, 0.45, 0);
      if(r.pessoa || r.dist < 0.45){
        const alvo = outros.find(o => melhorDistancia(a.v, o) < 0.45);
        if(alvo && !confirm("Este rosto parece ser o de “" + alvo.nome + "”, que já está cadastrado. Cadastrar mesmo assim?")){ CAP = null; await renderListaCadastro(); return; }
        break;
      }
    }
    passo.textContent = "Salvando…";
    try{
      const quem = (B.MY && (B.MY.name || B.MY.email)) || "admin";
      await B.fs.setDoc(B.fs.doc(B.db, "stores", B.STORE_ID, "pontoFaces", pessoa.uid), {
        uid: pessoa.uid, nome: pessoa.nome, samples: amostras, versao: 1,
        consentimento: { aceito:true, em:new Date().toISOString(), registradoPor: quem, texto: TEXTO_CONSENTIMENTO },
        criadoEm: new Date().toISOString()
      });
    }catch(e){
      passo.textContent = "Não foi possível salvar o cadastro facial."; aviso.textContent = erroRegras(e); CAP = null;
      const ini = elQ("pfCapIniciar"), cons = elQ("pfConsent"), preview = elQ("pfCapPreviewState");
      if(ini && cons){ ini.disabled = true; cons.disabled = false; cons.checked = false; }
      if(preview){ preview.hidden = false; preview.textContent = "Marque a autorização novamente para tentar outra captura."; }
      return;
    }
    CAP = null;
    await renderListaCadastro();
  }

  /* ===================== CONFIGURAÇÃO (cartão na aba Config) ===================== */
  async function carregarCfg(){
    const s = await B.fs.getDoc(refCfg());
    CFG = s.exists() ? Object.assign({},DEFAULTS,s.data()) : Object.assign({},DEFAULTS);
    return CFG;
  }
  function urlQuiosque(){ return location.origin + location.pathname + "?quiosque=1"; }

  function renderCard(){
    const host = elQ("faceCfgCard"); if(!host || !B || !B.isAdmin) return;
    host.innerHTML = `
    <div class="card" style="max-width:520px">
      <div class="cardHead"><h2>🙂 Reconhecimento facial (quiosque)</h2></div>
      <div class="hint" style="text-align:left;padding:0 0 8px">Um tablet fixo na loja reconhece quem está na frente e registra o ponto. Só o código numérico do rosto é guardado, não a foto.</div>
      <div class="field"><label><input type="checkbox" id="pfCfgAtivo" ${CFG.ativo ? "checked" : ""}/> Ativar reconhecimento facial</label></div>
      <div class="field"><label>Rigor do reconhecimento</label>
        <select id="pfCfgLimiar">
          <option value="0.55" ${CFG.limiar >= 0.54 ? "selected" : ""}>Mais flexível (reconhece mais fácil, erra um pouco mais)</option>
          <option value="0.50" ${(CFG.limiar > 0.47 && CFG.limiar < 0.54) ? "selected" : ""}>Equilibrado (recomendado)</option>
          <option value="0.45" ${CFG.limiar <= 0.47 ? "selected" : ""}>Rigoroso (erra menos, mas pode recusar com pouca luz)</option>
        </select></div>
      <div class="field"><label>Prova de vida (evita foto de celular na frente da câmera)</label>
        <select id="pfCfgVida"><option value="virar" ${CFG.provaDeVida === "virar" ? "selected" : ""}>Virar o rosto para um lado e voltar</option><option value="off" ${CFG.provaDeVida === "off" ? "selected" : ""}>Desligada</option></select></div>
      <div class="field"><label><input type="checkbox" id="pfCfgObrigatorio" ${CFG.exigirFacial ? "checked" : ""}/> Exigir reconhecimento facial para marcações normais</label><small>Ative somente depois de cadastrar os rostos. Funcionários sem cadastro deverão procurar a gestão; correções excepcionais continuam auditadas.</small></div>
      <div class="field"><label><input type="checkbox" id="pfCfgManual" ${CFG.permitirManual ? "checked" : ""} ${CFG.exigirFacial ? "disabled" : ""}/> Permitir registro manual no tablet (fica marcado ⚠️ para conferência)</label></div>
      <div class="pfRow" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
        <button class="btn good" id="pfCfgSalvar">Salvar</button>
        <button class="btn" id="pfCfgRostos">👤 Cadastrar / gerenciar rostos</button>
        <button class="btn" id="pfCfgAbrir">📷 Abrir quiosque agora</button>
      </div>
      <div class="hint" style="text-align:left;margin-top:10px">Endereço para deixar aberto no tablet: <b id="pfUrl">${esc(urlQuiosque())}</b>
        <button class="btn" id="pfCopiar" style="padding:3px 8px;margin-left:6px">Copiar</button></div>
      <div class="hint" style="text-align:left;margin-top:8px">⚠️ Controle interno de jornada. A conferência acontece no navegador e não substitui ponto homologado para fins legais. O rosto é dado pessoal sensível (LGPD): colete o consentimento de cada pessoa.</div>
    </div>`;
    elQ("pfCfgObrigatorio").onchange = () => { const m = elQ("pfCfgManual"); if(elQ("pfCfgObrigatorio").checked){ m.checked=false; m.disabled=true; } else m.disabled=false; };
    elQ("pfCfgSalvar").onclick = salvarCfg;
    elQ("pfCfgRostos").onclick = abrirCadastro;
    elQ("pfCfgAbrir").onclick = async () => { await salvarCfg(true); abrirQuiosque(); };
    elQ("pfCopiar").onclick = async () => { try{ await navigator.clipboard.writeText(urlQuiosque()); elQ("pfCopiar").textContent = "Copiado!"; }catch(e){ prompt("Copie o endereço:", urlQuiosque()); } };
  }

  async function salvarCfg(silencioso){
    const novaCfg = {
      ativo: !!elQ("pfCfgAtivo").checked,
      limiar: parseFloat(elQ("pfCfgLimiar").value) || DEFAULTS.limiar,
      provaDeVida: elQ("pfCfgVida").value === "off" ? "off" : "virar",
      permitirManual: !elQ("pfCfgObrigatorio").checked && !!elQ("pfCfgManual").checked,
      exigirFacial: !!elQ("pfCfgObrigatorio").checked
    };
    if(novaCfg.exigirFacial && !novaCfg.ativo){ alert("Ative o reconhecimento facial antes de torná-lo obrigatório."); return; }
    if(novaCfg.exigirFacial){
      try { await carregarGaleria(); } catch(e){ alert(erroRegras(e)); return; }
      if(!GALERIA.length){ alert("Cadastre os rostos da equipe antes de exigir reconhecimento facial."); return; }
    }
    try{
      await B.fs.setDoc(refCfg(), novaCfg);
      CFG = novaCfg;
      cfgStatus="pronto";
      renderBater();
      B.onFaceChange?.();
      if(silencioso !== true) alert("Configuração salva!");
    }catch(e){ alert(erroRegras(e)); }
  }

  /* ===================== REGISTRO FACIAL NO PRÓPRIO PONTO ===================== */
  const SELF = { rodando:false, video:null, stream:null, timer:null, fase:"", estavel:null, vida:null, pessoa:null, desc:null, d:Infinity, candidato:null, nTentativas:0 };
  function facialObrigatorio(){ return CFG.ativo && CFG.exigirFacial; }
  function podeRegistrarWeb(){ return cfgStatus === "pronto" && !facialObrigatorio(); }
  function renderBater(){
    const card = document.getElementById("pfBaterCard"), btn=document.getElementById("pfBaterBtn");
    const msg=document.getElementById("pfBaterInfo"), view=document.getElementById("viewBater");
    if(!card || !btn || !msg || !view) return;
    card.hidden = !CFG.ativo && cfgStatus === "pronto";
    view.classList.toggle("pfRequired",cfgStatus !== "pronto" || facialObrigatorio());
    btn.disabled = cfgStatus !== "pronto" || !CFG.ativo;
    msg.textContent = cfgStatus === "carregando" ? "Consultando a política de registro da loja..."
      : cfgStatus === "erro" ? "Não foi possível consultar a política de segurança. Contate o administrador."
      : !CFG.ativo ? "Reconhecimento facial não está habilitado nesta loja."
      : facialObrigatorio() ? "Registro obrigatório por biometria. Entrada, intervalo, retorno e saída exigem reconhecimento do rosto."
      : "Registre seu ponto pela câmera, sem selecionar seu nome manualmente.";
    btn.textContent = B && B.isAdmin ? "Abrir quiosque" : "Iniciar câmera";
  }
  function selfMsg(t,sub,isError){
    const el=document.getElementById("pfSelfMsg"), es=document.getElementById("pfSelfSub");
    if(el){el.textContent=t;el.style.color=isError?"#fca5a5":"#fff";}
    if(es) es.textContent=sub||"";
  }
  function selfAcoes(html){const el=document.getElementById("pfSelfAcoes");if(el)el.innerHTML=html||"";}
  function fecharMeuPonto(){
    SELF.rodando=false;clearTimeout(SELF.timer);
    if(SELF.stream) SELF.stream.getTracks().forEach(t=>{try{t.stop();}catch(e){}});
    SELF.stream=null;
    if(SELF.video) SELF.video.srcObject=null;
    SELF.video=null;SELF.pessoa=null;SELF.desc=null;
    const box=document.getElementById("pfSelf");if(box)box.remove();
  }
  function desenharMeuPonto(){
    injetarEstilo();
    fecharMeuPonto();
    const el=document.createElement("div");el.id="pfSelf";
    el.innerHTML=`<div class="pfSelfCard" role="dialog" aria-modal="true" aria-labelledby="pfSelfTitle">
      <header class="pfSelfHeader"><strong id="pfSelfTitle">ONDIS · Verificação facial</strong><button id="pfSelfFechar" type="button" aria-label="Fechar verificação">Fechar ✕</button></header>
      <div class="pfSelfGrid"><div class="pfSelfCam"><video id="pfSelfVideo" autoplay playsinline muted></video><div class="pfSelfOval"></div></div>
      <div class="pfSelfInfo"><h2 id="pfSelfMsg">Iniciando câmera...</h2><p id="pfSelfSub">Alinhe seu rosto na área indicada.</p><div id="pfSelfAcoes"></div><small>O reconhecimento acontece neste dispositivo. Caso não consiga, peça ajuda ao responsável pela loja.</small></div></div>
    </div>`;
    document.body.appendChild(el);
    el.querySelector("#pfSelfFechar").onclick=fecharMeuPonto;
    SELF.video=el.querySelector("#pfSelfVideo");
  }
  async function abrirMeuPonto(){
    if(cfgStatus !== "pronto"){alert("Configurações de ponto ainda não foram carregadas.");return;}
    if(!CFG.ativo){alert("O reconhecimento facial não está ativo nesta loja.");return;}
    if(!B || !B.MY || !B.STORE_ID){alert("Aguarde a identificação do funcionário e da loja.");return;}
    if(B.isAdmin){abrirQuiosque();return;}
    desenharMeuPonto();
    try{
      // Ligar primeiro a câmera: falhas do banco não podem parecer falha do dispositivo.
      SELF.stream=await abrirCamera(SELF.video);
      selfMsg("Câmera ligada", "Carregando seu cadastro facial…");
      // O funcionário só consulta o seu próprio cadastro: não acessa a galeria da loja.
      const ref=B.fs.doc(B.db,"stores",B.STORE_ID,"pontoFaces",B.MY.uid);
      const snap=await B.fs.getDoc(ref);
      if(!snap.exists() || !Array.isArray(snap.data().samples) || !snap.data().samples.length){
        selfMsg("Rosto não cadastrado","A câmera funciona, mas sua biometria não foi encontrada nesta loja. Peça o cadastro ao gestor.",true);return;
      }
      SELF.pessoa={uid:B.MY.uid,nome:B.MY.name||B.MY.email||"Funcionário",samples:snap.data().samples};
      await carregarLib();
      if(!document.getElementById("pfSelf"))return;
      SELF.rodando=true;SELF.fase="busca";SELF.estavel=criarEstavel(3);SELF.vida=criarVida();
      selfMsg("Olhe para a câmera","Fique sozinho(a), de frente e em local bem iluminado.");
      repetirMeuPonto();
    }catch(e){
      console.error("Verificação facial:",e);
      const negado = e && (e.code === "permission-denied" || /missing or insufficient permissions/i.test(String(e.message||"")));
      const msg = negado ? "O Firebase negou acesso ao seu cadastro facial. Solicite ao gestor a revisão do acesso."
        : e?.name === "NotAllowedError" ? "Autorize o uso da câmera no navegador."
        : e?.name === "NotFoundError" ? "Nenhuma câmera foi encontrada."
        : (e?.message || "Tente novamente ou procure o administrador.");
      selfMsg(SELF.stream ? "Câmera ligada — verificação indisponível" : "A câmera não iniciou", msg, true);
    }
  }
  async function repetirMeuPonto(){
    if(!SELF.rodando)return;
    try{
      if(SELF.video && SELF.video.readyState>=2 && (SELF.fase==="busca" || SELF.fase==="vida")){
        const todos=await detectar(SELF.video,true);
        if(!SELF.rodando)return;
        const validos=todos.filter(d=>d.box && d.descriptor && d.score>=0.6 && d.box.width >= (SELF.video.videoWidth||640)*MIN_FACE);
        if(validos.length!==1){SELF.estavel.reset();selfMsg("Apenas uma pessoa por vez","Posicione seu rosto sozinho(a) na câmera.");}
        else{
          const f=validos[0], d=melhorDistancia(f.descriptor,SELF.pessoa);
          if(!(d<=CFG.limiar)){
            SELF.estavel.reset();selfMsg("Não reconheci seu rosto","Ajuste iluminação e posição. Se persistir, solicite novo cadastro.",true);
          }else if(SELF.fase==="busca"){
            if(SELF.estavel.push(SELF.pessoa.uid)){
              SELF.d=d;
              // Uma prova de presença simples; não é detecção certificada de apresentação fraudulenta.
              if(CFG.provaDeVida==="virar" || CFG.exigirFacial){
                SELF.fase="vida";SELF.vida=criarVida();selfMsg("Identidade encontrada","Vire o rosto para um lado e depois olhe para frente.");
              }else confirmarMeuPonto();
            }else selfMsg("Reconhecendo...","Mantenha o rosto centralizado.");
          }else if(SELF.fase==="vida"){
            if(SELF.vida.push(giro(f.pts))){SELF.d=d;confirmarMeuPonto();}
            else selfMsg("Confirmação de presença",SELF.vida.virou()?"Agora volte a olhar para frente.":"Vire o rosto para um lado.");
          }
        }
      }
    }catch(e){console.error("Leitura facial:",e);selfMsg("Falha na leitura","Tente novamente ou informe ao administrador.",true);}
    if(SELF.rodando && (SELF.fase === "busca" || SELF.fase === "vida")) SELF.timer=setTimeout(repetirMeuPonto,260);
  }
  function confirmarMeuPonto(){
    SELF.fase="confirmado";
    // Desliga câmera assim que a comparação está concluída.
    if(SELF.stream)SELF.stream.getTracks().forEach(t=>{try{t.stop();}catch(e){}});
    SELF.stream=null;
    const pessoa=SELF.pessoa;
    const reg=B.getPontos().find(p=>p.id===pessoa.uid+"_"+B.hojeStr())||{marcacoes:{}};
    const ops=opcoesDeBatida(reg);
    selfMsg("Olá, "+(pessoa.nome||"Funcionário").split(" ")[0]+"!","Rosto verificado. Escolha a marcação que deseja registrar.");
    selfAcoes(ops.length ? ops.map(t=>`<button type="button" data-pf-t="${t}">${esc(TIPOS[t].rot)}</button>`).join("") : "<p>Jornada já encerrada.</p>");
    const cont=document.getElementById("pfSelfAcoes");
    cont?.querySelectorAll("[data-pf-t]").forEach(el=>el.onclick=()=>salvarMeuPonto(el.dataset.pfT));
  }
  async function salvarMeuPonto(tipo){
    if(!SELF.rodando || SELF.fase!=="confirmado" || !SELF.pessoa)return;
    SELF.fase="gravando";selfAcoes("");selfMsg("Registrando...","Aguarde a confirmação do servidor.");
    const res=await registrarBatida(SELF.pessoa,tipo,{metodo:"facial",dist:Math.round(SELF.d*1000)/1000});
    if(!document.getElementById("pfSelf"))return;
    if(res.ok){
      SELF.fase="concluido";
      selfMsg(TIPOS[tipo].rot+" registrada às "+res.hora,"Registro realizado com sucesso.");
      selfAcoes('<button type="button" id="pfSelfOK">Concluir</button>');
      document.getElementById("pfSelfOK").onclick=fecharMeuPonto;
    }else{
      SELF.fase="erro";
      selfMsg("Registro não concluído",res.msg,true);
      selfAcoes('<button type="button" id="pfSelfRetry">Tentar novamente</button>');
      document.getElementById("pfSelfRetry").onclick=()=>abrirMeuPonto();
    }
  }
  // Estilo escopado, não interfere nos demais módulos ONDIS.
  function estilizarMeuPonto(){
    if(document.getElementById("pfSelfStyle"))return;
    const s=document.createElement("style");s.id="pfSelfStyle";
    s.textContent=`
      #pfSelf{position:fixed;inset:0;background:rgba(9,11,17,.85);z-index:2147483001;display:grid;place-items:center;padding:20px;font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial}
      #pfSelf .pfSelfCard{background:#171b25;border:1px solid #333849;color:white;border-radius:20px;width:min(100%,980px);overflow:hidden;box-shadow:0 30px 100px #0009}
      #pfSelf .pfSelfHeader{position:static;background:#202634;padding:17px 20px;border-bottom:1px solid #333849;display:flex;justify-content:space-between;align-items:center}
      #pfSelf .pfSelfHeader strong{font-size:17px}#pfSelf .pfSelfHeader button{background:none;color:#fff;border:1px solid #5d6371;padding:9px 14px;border-radius:9px;cursor:pointer}
      #pfSelf .pfSelfGrid{display:grid;grid-template-columns:1.15fr 1fr;gap:20px;padding:22px}
      #pfSelf .pfSelfCam{position:relative;aspect-ratio:4/3;background:#080b12;border-radius:16px;overflow:hidden;border:2px solid #505764}
      #pfSelf .pfSelfCam video{width:100%;height:100%;object-fit:cover;transform:scaleX(-1)}
      #pfSelf .pfSelfOval{position:absolute;inset:10% 25%;border:2px dashed #f0a6ba;border-radius:50%;pointer-events:none}
      #pfSelf .pfSelfInfo{display:flex;flex-direction:column;justify-content:center;gap:15px}
      #pfSelf .pfSelfInfo h2{font-size:clamp(21px,3vw,28px);font-weight:850;color:white}#pfSelf .pfSelfInfo p{color:#cad2df;font-size:15px;line-height:1.5}
      #pfSelf .pfSelfInfo small{color:#9ba5b6;font-size:11px;line-height:1.5}
      #pfSelf #pfSelfAcoes{display:flex;flex-direction:column;gap:9px}#pfSelf #pfSelfAcoes button{border:none;background:#bb2045;color:white;font-weight:850;padding:15px;border-radius:11px;cursor:pointer;font-size:15px}
      @media(max-width:700px){#pfSelf{padding:9px}#pfSelf .pfSelfGrid{grid-template-columns:1fr;padding:14px}#pfSelf .pfSelfCam{aspect-ratio:16/9}#pfSelf .pfSelfHeader{padding:11px}}
    `;
    document.head.appendChild(s);
  }
  /* ===================== INICIALIZAÇÃO ===================== */
  async function init(bridge){
    B=bridge;
    cfgStatus="carregando";
    renderBater();
    try{
      await carregarCfg();cfgStatus="pronto";
      if(B.isAdmin){renderCard();if(/[?&]quiosque=1/.test(location.search))abrirQuiosque();}
    }catch(e){cfgStatus="erro";console.error("Configuração facial:",e);}
    estilizarMeuPonto();renderBater();B.onFaceChange?.();
  }
  // Não expor funções internas de gravação nem simuladores de identificação em produção.
  window.PontoFacial={
    init, abrirQuiosque, fecharQuiosque, abrirCadastro, abrirMeuPonto, fecharMeuPonto,
    podeRegistrarWeb, renderBater, facialObrigatorio
  };
})();
