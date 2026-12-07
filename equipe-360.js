/* =====================================================================
   EQUIPE 360° — desempenho real da equipe de UMA loja
   ---------------------------------------------------------------------
   Antes esta tela era uma maquete com nomes e números fixos (iguais em
   qualquer loja). Agora tudo vem de  stores/{loja ativa}/...  :
     app/state     -> vendedores ativos
     caixa_vendas  -> faturamento, vendas, ticket e peças por vendedor
     records       -> atendimentos (vendeu / não vendeu) -> conversão
     ponto         -> quem já bateu o ponto hoje
   Os cálculos seguem as mesmas regras da “Performance 360°” do Finance.
   ===================================================================== */
(function(){
  "use strict";

  const num = v => { const n = Number(v); return isFinite(n) ? n : 0; };
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
  const money = v => num(v).toLocaleString("pt-BR", { style:"currency", currency:"BRL" });
  const pct = v => (v == null ? "—" : num(v).toFixed(1).replace(".", ",") + "%");
  const MESES = ["janeiro","fevereiro","março","abril","maio","junho","julho","agosto","setembro","outubro","novembro","dezembro"];

  // nome sem acento, minúsculo e com espaços normalizados (para ligar o ponto ao vendedor)
  function norm(s){
    return String(s == null ? "" : s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
  }
  function rotuloMes(ym){
    const p = String(ym || "").split("-");
    const m = MESES[(parseInt(p[1], 10) || 1) - 1] || "";
    return m ? (m.charAt(0).toUpperCase() + m.slice(1) + " de " + p[0]) : ym;
  }

  // ONDIS Intelligence · análises determinísticas e auditáveis.
  // Não são avaliações psicológicas, não inferem causa certa nem substituem
  // a análise do gestor. Registros antigos sem categoria/perfil continuam válidos.
  function analisarInteligencia(dados){
    const mes = String(dados.mes || "");
    const hoje = String(dados.hoje || "");
    const sellers = (dados.sellers || []).filter(s => s && s.active !== false);
    const registros = (dados.records || []).filter(r => r && r.monthKey === mes &&
      (r.outcome === "sold" || r.outcome === "nosold") && r.source !== "caixa");
    const valid = n => Number.isFinite(Number(n)) ? Number(n) : 0;
    const divided = (a,b) => b > 0 ? a/b : 0;
    const nomes = Object.fromEntries(sellers.map(s => [String(s.id),String(s.name||"Vendedor") ]));
    const hourOf = r => {
      const t = valid(r.tsStart); if(t < 1e11) return null;
      const h = new Date(t).getHours(); return h >= 7 && h <= 23 ? h : null;
    };
    const histHora = new Map();
    registros.forEach(r => {const h = hourOf(r); if(h != null) histHora.set(h,(histHora.get(h)||0)+1);});
    const pico = [...histHora.entries()].sort((a,b)=>b[1]-a[1]).slice(0,2)
      .filter(a=>a[1]>=3).map(a=>a[0]);
    const perfPeso = { rapida:1, rapido:1, padrao:1, consultiva:1.25,
      consultivo:1.25, complexa:1.5, complexo:1.5 };
    function peso(r){
      const prof = norm(r.attendanceProfile || 'padrao');
      return (perfPeso[prof]||1) + (pico.includes(hourOf(r)) ? .25 : 0);
    }
    const categories = new Map();
    function addCategory(c, sold){
      c = String(c||'').trim(); if(!c) return;
      const d = categories.get(c) || {categoria:c, atendimentos:0, vendas:0};
      d.atendimentos++;
      if(sold) d.vendas++;
      categories.set(c,d);
    }
    const info = sellers.map(s => {
      const id = String(s.id);
      const mine = registros.filter(r => String(r.sellerId) === id);
      const sold = mine.filter(r => r.outcome === 'sold');
      const faturamento = sold.reduce((a,r)=>a+valid(r.value),0);
      const pecas = sold.reduce((a,r)=>a+valid(r.pieces),0);
      const porDia = new Map(); const cat = new Map();
      mine.forEach(r => {
        const d = String(r.dateKey||''); if(d) porDia.set(d,(porDia.get(d)||0)+valid(r.outcome==='sold'?r.value:0));
        let cats = r.outcome === 'sold'
          ? (Array.isArray(r.soldCategories) ? r.soldCategories : [])
          : [r.noSale?.itemType || r.category || ''];
        cats = [...new Set(cats.map(c=>String(c||'').trim()).filter(Boolean))];
        for(const c of cats){
          addCategory(c,r.outcome==='sold');
          const item=cat.get(c) || {categoria:c,atendimentos:0,vendas:0};
          item.atendimentos++; if(r.outcome==='sold') item.vendas++;
          cat.set(c,item);
        }
      });
      const dias = [...porDia.values()];
      const media = divided(dias.reduce((a,b)=>a+b,0),dias.length);
      const desv = dias.length > 1 ? Math.sqrt(divided(dias.reduce((a,x)=>a+(x-media)**2,0),dias.length)) : 0;
      const consistencia = dias.length >= 3 && media > 0 ? Math.max(0,Math.round(100 - desv/media*65)) : null;
      const pesadas = mine.reduce((a,r)=>a+peso(r),0);
      const nosold = mine.filter(r=>r.outcome==='nosold');
      return {id,nome:nomes[id]||'Vendedor',atendimentos:mine.length,
        vendas:sold.length,conversao:mine.length?100*sold.length/mine.length:null,
        faturamento,ticket:divided(faturamento,sold.length),pa:divided(pecas,sold.length),
        consistencia,diasAtivos:dias.length,ponderadas:pesadas,
        horariosPico:mine.filter(r=>pico.includes(hourOf(r))).length,
        categoria:[...cat.values()].map(c=>({...c,conversao:100*c.vendas/c.atendimentos})).sort((a,b)=>b.atendimentos-a.atendimentos),
        motivos:nosold.reduce((a,r)=>{const k=String(r.noSale?.reason||'Não informado');a[k]=(a[k]||0)+1;return a;},{})};
    });
    const total = registros.length;
    const vendasTotal=registros.filter(r=>r.outcome==='sold');
    const receita=vendasTotal.reduce((a,r)=>a+valid(r.value),0);
    const convGeral = total?100*vendasTotal.length/total:null;
    const ticketGeral=divided(receita,vendasTotal.length);
    const oportunidadesEsperadas=divided(total,sellers.length);
    const categorias = [...categories.values()].map(c=>({...c,conversao:100*c.vendas/c.atendimentos}))
      .sort((a,b)=>b.atendimentos-a.atendimentos);
    const categoriasIndex=Object.fromEntries(categorias.map(c=>[c.categoria,c]));
    const indiceDisponivel=total>=12 && sellers.length>=2;
    const pesoTotal=info.reduce((a,x)=>a+x.ponderadas,0);
    const parteIdeal=divided(pesoTotal,sellers.length);
    const desvioMedio=divided(info.reduce((a,x)=>a+Math.abs(x.ponderadas-parteIdeal),0),sellers.length);
    const justica=indiceDisponivel && parteIdeal>0
      ? Math.round(Math.max(0,100 - 100*desvioMedio/parteIdeal)) : null;
    for(const x of info){
      const hipoteses=[];const formacoes=[];
      const suficiente=x.atendimentos>=8;
      if(total>=15 && x.atendimentos < oportunidadesEsperadas*.7){
        hipoteses.push('Menos oportunidades registradas que a média da equipe');
        formacoes.push('Revisar escala, distribuição de atendimento e disponibilidade');
      }
      if(suficiente && convGeral!==null && x.conversao<convGeral-10){
        hipoteses.push('Conversão abaixo da média da equipe');
        formacoes.push('Praticar sondagem, objeções e técnicas de fechamento');
      }
      if(x.vendas>=3 && ticketGeral>0 && x.ticket<ticketGeral*.8){
        hipoteses.push('Ticket médio abaixo da referência da equipe');
        formacoes.push('Trabalhar combinações, valor percebido e venda complementar');
      }
      const catFrac=x.categoria.filter(c=>c.atendimentos>=5 &&
        categoriasIndex[c.categoria]?.atendimentos>=8 &&
        c.conversao<categoriasIndex[c.categoria].conversao-15);
      if(catFrac.length){
        hipoteses.push('Conversão menor na categoria '+catFrac[0].categoria);
        formacoes.push('Reforçar conhecimento técnico da categoria '+catFrac[0].categoria);
      }
      const especialidades=x.categoria.filter(c=>c.atendimentos>=5 && c.conversao>=55)
        .sort((a,b)=>b.conversao-a.conversao).slice(0,2).map(c=>c.categoria);
      let perfil='Em observação';
      if(x.atendimentos>=8){
        if(x.conversao>=Math.max(60,(convGeral||0)+8))perfil='Especialista em conversão';
        else if(x.vendas>=3 && ticketGeral>0 && x.ticket>=ticketGeral*1.2)perfil='Foco em alto ticket';
        else if(x.atendimentos>=oportunidadesEsperadas*1.3)perfil='Alto volume de atendimentos';
        else if(x.categoria.length>=3)perfil='Atuação multcategoria';
        else perfil='Perfil comercial equilibrado';
      }
      if(x.atendimentos<8)hipoteses.push('Amostra insuficiente para diagnóstico individual');
      x.dna={perfil,especialidades,hipoteses,treinamentos:[...new Set(formacoes)],
        confianca:x.atendimentos>=15?'moderada':x.atendimentos>=8?'exploratória':'insuficiente'};
    }
    const hojeReg=registros.filter(r=>r.dateKey===hoje);
    const base=registros.filter(r=>r.dateKey!==hoje && r.dateKey>=dateMinus(hoje,7) && r.dateKey<hoje);
    const todaySales=hojeReg.filter(r=>r.outcome==='sold');
    const baseSales=base.filter(r=>r.outcome==='sold');
    const alertas=[];
    if(hojeReg.length>=5 && base.length>=10){
      const delta=100*divided(todaySales.length,hojeReg.length)-100*divided(baseSales.length,base.length);
      if(delta <= -15)alertas.push({nivel:'atenção',tipo:'Conversão',texto:'Queda de '+Math.abs(delta).toFixed(1)+' p.p. frente aos últimos 7 dias anteriores.'});
    }
    if(todaySales.length>=3 && baseSales.length>=5){
      const t=divided(todaySales.reduce((a,r)=>a+valid(r.value),0),todaySales.length);
      const b=divided(baseSales.reduce((a,r)=>a+valid(r.value),0),baseSales.length);
      if(b>0 && t<b*.7)alertas.push({nivel:'atenção',tipo:'Ticket médio',texto:'Ticket de hoje mais de 30% abaixo da referência recente.'});
    }
    const espera=Math.max(0,Math.min(999,Math.floor(valid(dados.clientesAguardando))));
    if(espera>0)alertas.unshift({nivel:'atenção',tipo:'Clientes aguardando',texto:espera+' cliente(s) informado(s) manualmente na Lista da Vez.'});
    if(!alertas.length)alertas.push({nivel:'estável',tipo:'Radar',texto:'Nenhum desvio acionado pelos critérios atuais; mantenha os dados atualizados.'});
    return {mes,hoje,info,categorias,justica,indiceDisponivel,pico,total,
      oportunidadesEsperadas,conversao:convGeral,ticket:ticketGeral,alertas,
      baseAtendimento:'Registros da Lista da Vez; trocas e vendas do caixa não entram na conversão.'};
  }
  function dateMinus(ymd,days){
    const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd||''));
    if(!m)return '';
    const d=new Date(Date.UTC(+m[1],+m[2]-1,+m[3]));
    d.setUTCDate(d.getUTCDate()-days);
    return d.toISOString().slice(0,10);
  }

  function relatorioInteligencia(intel){
    if(!intel)return '<div class="insight">Sem dados para análise.</div>';
    const detalhes=intel.info.map(x=>{
      const d=x.dna;
      return '<details class="ondisDnaSeller"><summary><strong>'+esc(x.nome)+'</strong><span>'+esc(d.perfil)+'</span><b>'+pct(x.conversao)+'</b></summary>'+
        '<div class="ondisDnaSellerBody"><p><b>ONDIS DNA:</b> '+esc(d.perfil)+'. <b>Consistência:</b> '+(x.consistencia===null?'Amostra insuficiente':x.consistencia+' / 100')+'. <b>Confiança:</b> '+esc(d.confianca)+'.</p>'+
        '<p><b>Especialidades observadas:</b> '+(d.especialidades.length?esc(d.especialidades.join(', ')):'Ainda não identificadas')+'</p>'+
        '<p><b>Possíveis obstáculos:</b> '+esc(d.hipoteses.join('; ')||'Nenhum desvio relevante na amostra')+'</p>'+
        '<p><b>Treinamentos sugeridos:</b> '+esc(d.treinamentos.join('; ')||'Acompanhamento e práticas de atendimento')+'</p>'+
        '<small>Oportunidades: '+x.atendimentos+' · vendas: '+x.vendas+' · ticket: '+money(x.ticket)+' · P.A.: '+x.pa.toFixed(2)+'</small></div></details>';
    }).join('');
    const cats=intel.categorias.length
      ? '<table class="table"><thead><tr><th>Categoria</th><th>Oportunidades</th><th>Vendas</th><th>Conversão</th></tr></thead><tbody>'+intel.categorias.map(c=>'<tr><td>'+esc(c.categoria)+'</td><td>'+c.atendimentos+'</td><td>'+c.vendas+'</td><td>'+pct(c.conversao)+'</td></tr>').join('')+'</tbody></table>'
      : '<p>Comece a informar a categoria nos atendimentos vendidos e não vendidos.</p>';
    const fairness='<div class="ondisIntelScore"><strong>'+(intel.justica===null?'—':intel.justica+'/100')+'</strong><span>'+ (intel.justica===null?'Amostra insuficiente':'Equilíbrio estimado de oportunidades ponderadas')+'</span></div>'+
      '<p class="ondisIntelNote">Índice indicativo: considera quantidade de atendimentos, horários de pico e complexidade informada. Sem dados de disponibilidade por horário, NÃO representa julgamento definitivo de justiça.</p>'+
      '<table class="table"><thead><tr><th>Vendedor</th><th>Atendimentos</th><th>No pico</th><th>Peso ajustado</th></tr></thead><tbody>'+intel.info.map(x=>'<tr><td>'+esc(x.nome)+'</td><td>'+x.atendimentos+'</td><td>'+x.horariosPico+'</td><td>'+x.ponderadas.toFixed(1).replace('.',',')+'</td></tr>').join('')+'</tbody></table>';
    return '<section class="card" id="ondisDnaSection"><h2>ONDIS DNA · Perfis e diagnóstico</h2><p class="ondisIntelNote">Características observadas em registros, não traços pessoais ou diagnóstico de causa comprovada. Clique no vendedor para ver detalhes.</p>'+detalhes+'</section>'+
      '<section class="card" id="ondisCompetenciasSection"><h2>Conversão por categoria · Mapa de competências</h2>'+cats+'<p class="ondisIntelNote">Uma venda com múltiplas categorias pode aparecer em mais de uma linha; sem categoria informada, o registro não entra neste quadro.</p></section>'+
      '<section class="card" id="ondisJusticaSection"><h2>Índice de justiça comercial</h2>'+fairness+'</section>'+
      '<section class="card" id="ondisRadarSection"><h2>Radar de desempenho</h2>'+intel.alertas.map(a=>'<div class="insight"><b>'+esc(a.tipo)+'</b>'+esc(a.texto)+'</div>').join('')+'</section>';
  }
  function injetarIntelStyles(){
    if(document.getElementById('ondisDnaStyles'))return;
    const css=document.createElement('style');css.id='ondisDnaStyles';
    css.textContent='.ondisDnaSeller{border:1px solid #e8d8da;border-radius:12px;margin:8px 0;background:#fff;overflow:hidden}'+
      '.ondisDnaSeller summary{cursor:pointer;padding:14px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}'+
      '.ondisDnaSeller summary span{color:#852637;font-weight:700;font-size:12px}.ondisDnaSellerBody{padding:3px 15px 14px;border-top:1px solid #f0e5e8}'+
      '.ondisDnaSellerBody p{margin:10px 0;line-height:1.5}.ondisIntelNote{font-size:12px;line-height:1.6;opacity:.76;margin:8px 0 15px}'+
      '.ondisIntelScore{display:flex;gap:16px;align-items:center;margin:14px 0}.ondisIntelScore strong{font-size:32px;color:#922b40}'+
      '#ondisDnaSection .table,#ondisJusticaSection .table,#ondisCompetenciasSection .table{width:100%;border-collapse:collapse}';
    document.head.appendChild(css);
  }
  function renderInteligenciaEquipe(intel){
    const coach=document.getElementById('e360Coach');if(!coach)return;
    const main=coach.closest('main');if(!main)return;
    let root=document.getElementById('ondisDnaBlocks');
    if(!root){root=document.createElement('div');root.id='ondisDnaBlocks';main.insertBefore(root,coach.closest('section.card'));}
    injetarIntelStyles();root.innerHTML=relatorioInteligencia(intel);
  }

  // dados = { mes:"2026-11", hoje:"2026-11-05", sellers, sales, records, pontos }
  // Diferença efetivamente recebida, sem duplicar vendas do Caixa.
  function extraTroca(r){
    if(!r || (r.outcome!=='exchange' && !r.noSale?.isExchange))return 0;
    const ex=r.exchange||{};
    const antes=num(ex.oldValue??ex.originalValue),depois=num(ex.newValue??ex.replacementValue);
    const acrescimo=Math.max(0,Math.round((depois-antes)*100));
    const pago=Math.max(0,Math.round(num(ex.paidAmount)*100));
    return Math.min(acrescimo,pago)/100;
  }
  function calcular(dados){
    const ym = dados.mes, hoje = dados.hoje;
    const vendedores = (dados.sellers || []).filter(x => x && x.active !== false);
    const vendas = (dados.sales || []).filter(s => s && s.status !== "cancelada" && String(s.createdAt || "").slice(0, 7) === ym);
    const atend = (dados.records || []).filter(r => r && r.monthKey === ym && r.source !== "caixa" && (r.outcome === "sold" || r.outcome === "nosold"));
    const trocas = (dados.records || []).filter(r => r && r.monthKey === ym && (r.outcome === "exchange" || r.noSale?.isExchange));
    const pontosHoje = (dados.pontos || []).filter(p => p && p.data === hoje && p.marcacoes && p.marcacoes.entrada);

    const idsVend = vendedores.map(x => x.id);
    const idsVendas = vendas.map(s => s.sellerId).filter(Boolean);
    const ids = Array.from(new Set(idsVend.concat(idsVendas)));
    const nomeDe = id => { const v = vendedores.find(x => x.id === id); return v ? (v.name || "Vendedor") : "Ex-vendedor"; };

    // ponto de hoje por nome (exato; senão pelo primeiro nome se for único)
    const pontoPorNome = {};
    pontosHoje.forEach(p => { pontoPorNome[norm(p.nome)] = p.marcacoes.entrada.hora || "✔"; });
    const chaves = Object.keys(pontoPorNome);
    function pontoDe(nome){
      const n = norm(nome);
      if(pontoPorNome[n]) return { estado:"presente", hora:pontoPorNome[n] };
      const primeiro = n.split(" ")[0];
      const iguais = chaves.filter(k => k.split(" ")[0] === primeiro);
      if(primeiro && iguais.length === 1) return { estado:"presente", hora:pontoPorNome[iguais[0]] };
      return { estado: chaves.length ? "ausente" : "semDados", hora:"" };
    }

    const linhas = ids.map(id => {
      const vs = vendas.filter(s => s.sellerId === id);
      const fat = vs.reduce((a, s) => a + num(s.total), 0);
      const extra=trocas.filter(r=>r.sellerId===id).reduce((a,r)=>a+extraTroca(r),0);
      const pecas = vs.reduce((a, s) => a + (s.items || []).reduce((q, i) => q + num(i.qty), 0), 0);
      const at = atend.filter(r => r.sellerId === id);
      const conv = at.filter(r => r.outcome === "sold").length;
      const ativo = idsVend.indexOf(id) !== -1;
      return {
        id, nome: nomeDe(id), ativo,
        faturamento: fat+extra, acrescimoTrocas:extra, vendas: vs.length,
        ticket: vs.length ? fat / vs.length : 0, pa: vs.length ? pecas / vs.length : 0,
        atendimentos: at.length, convertidos: conv, conversao: at.length ? conv / at.length * 100 : null,
        ponto: ativo ? pontoDe(nomeDe(id)) : { estado:"semDados", hora:"" }
      };
    }).sort((a, b) => b.faturamento - a.faturamento || b.atendimentos - a.atendimentos);

    const fatTotal = vendas.reduce((a,s)=>a+num(s.total),0) + trocas.reduce((a,r)=>a+extraTroca(r),0);
    const convTotal = atend.filter(r => r.outcome === "sold").length;
    const ativosLinhas = linhas.filter(l => l.ativo);
    const presentes = ativosLinhas.filter(l => l.ponto.estado === "presente").length;

    const kpis = {
      equipe: vendedores.length, presentes, temPonto: chaves.length > 0,
      conversao: atend.length ? convTotal / atend.length * 100 : null,
      atendimentos: atend.length, faturamento: fatTotal, vendas: vendas.length,
      ticket: vendas.length ? fatTotal / vendas.length : 0
    };

    // ---- coaching (leituras simples, sem inventar números) ----
    const dicas = [];
    const comVenda = linhas.filter(l => l.vendas > 0);
    if(comVenda.length){
      const t = comVenda[0];
      dicas.push({ titulo: t.nome + " lidera o mês com " + money(t.faturamento) + ".", texto: t.vendas + " venda(s), ticket médio de " + money(t.ticket) + "." });
    }
    if(kpis.conversao != null){
      linhas.filter(l => l.ativo && l.atendimentos >= 5 && l.conversao != null && l.conversao < kpis.conversao - 10).forEach(l => {
        dicas.push({ titulo: l.nome + " converte " + pct(l.conversao) + " — abaixo da equipe (" + pct(kpis.conversao) + ").",
                     texto: "Foram " + l.atendimentos + " atendimentos. Vale acompanhar a abordagem e os motivos de “não vendeu”." });
      });
    }
    linhas.filter(l => l.ativo && l.vendas === 0 && l.atendimentos > 0).forEach(l => {
      dicas.push({ titulo: l.nome + " ainda não vendeu neste mês.", texto: l.atendimentos + " atendimento(s) registrado(s) sem venda." });
    });
    if(kpis.temPonto){
      const sem = ativosLinhas.filter(l => l.ponto.estado === "ausente").map(l => l.nome);
      if(sem.length) dicas.push({ titulo: "Sem ponto registrado hoje: " + sem.join(", ") + ".", texto: "Confira se o nome no Ponto é igual ao do cadastro de vendedores." });
    }

    return { mes: ym, rotuloMes: rotuloMes(ym), hoje, kpis, linhas, dicas, inteligencia: analisarInteligencia({sellers:vendedores,records:atend,mes:ym,hoje}) };
  }

  function pontoHtml(p){
    if(p.estado === "presente") return '<span class="pill good">✔ ' + esc(p.hora) + "</span>";
    if(p.estado === "ausente") return '<span class="pill warn">sem ponto</span>';
    return '<span style="opacity:.55">—</span>';
  }

  // Preenche a página (ids e360*). `r` é o resultado de calcular().
  function render(r, loja){
    const $ = id => document.getElementById(id);
    if($("e360Loja")) $("e360Loja").textContent = loja || "";
    if($("e360Mes")) $("e360Mes").textContent = r.rotuloMes;
    const k = r.kpis;
    if($("e360Kpis")) $("e360Kpis").innerHTML =
      '<div class="kpi"><small>Equipe ativa</small><b>' + k.equipe + "</b><em>" +
        (k.temPonto ? (k.presentes + " presente(s) hoje") : "sem ponto hoje") + "</em></div>" +
      '<div class="kpi"><small>Conversão do mês</small><b>' + pct(k.conversao) + "</b><em>" + k.atendimentos + " atendimento(s)</em></div>" +
      '<div class="kpi"><small>Faturamento do mês</small><b>' + money(k.faturamento) + "</b><em>" + k.vendas + " venda(s)</em></div>" +
      '<div class="kpi"><small>Ticket médio</small><b>' + (k.vendas ? money(k.ticket) : "—") + "</b><em>por venda</em></div>";

    if($("e360Tabela")){
      if(!r.linhas.length){
        $("e360Tabela").innerHTML = '<div class="insight"><b>Nenhum vendedor cadastrado nesta loja.</b>Cadastre a equipe no painel principal (Lista da Vez).</div>';
      } else {
        $("e360Tabela").innerHTML = '<table class="table"><tr><th>Vendedor</th><th>Faturamento</th><th>Vendas</th><th>Ticket</th><th>P.A.</th><th>Atend.</th><th>Conversão</th><th>Ponto hoje</th></tr>' +
          r.linhas.map(l => "<tr><td><b>" + esc(l.nome) + "</b>" + (l.ativo ? "" : ' <small style="opacity:.6">(inativo)</small>') + "</td><td>" + money(l.faturamento) + "</td><td>" + l.vendas + "</td><td>" +
            (l.vendas ? money(l.ticket) : "—") + "</td><td>" + (l.vendas ? l.pa.toFixed(1).replace(".", ",") : "—") + "</td><td>" + l.atendimentos + "</td><td>" + pct(l.conversao) + "</td><td>" + pontoHtml(l.ponto) + "</td></tr>").join("") + "</table>";
      }
    }
    renderInteligenciaEquipe(r.inteligencia);
    if($("e360Coach")){
      $("e360Coach").innerHTML = r.dicas.length
        ? r.dicas.map(d => '<div class="insight"><b>' + esc(d.titulo) + "</b>" + esc(d.texto) + "</div>").join("")
        : '<div class="insight"><b>Ainda não há dados suficientes neste mês.</b>Conforme a equipe registrar atendimentos e vendas, as leituras aparecem aqui.</div>';
    }
  }

  window.Equipe360 = { calcular, render, analisarInteligencia, relatorioInteligencia, norm, money, pct, rotuloMes };
})();
