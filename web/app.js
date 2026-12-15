/*
 * app.js — estado, navegação e renderização das views.
 * Depende de window.Logic, window.Store, window.Exporter, window.XLSX.
 */
(function () {
  "use strict";

  const LS_THEME = "atribuicao.theme";
  const LS_META = "atribuicao.metaCH";
  // Sessão de edição emitida pelo Apps Script após o login com o Google (vale
  // horas, não a 1 h do ID token) e guardada para sobreviver a recarregar a página.
  const LS_SESSION = "atribuicao.session";

  const state = {
    disciplinas: [],
    professores: [],
    selProf: null,
    selDiscOrdem: null,
    dirty: new Set(), // Ordem das disciplinas com atribuição a gravar
    dirtyProf: new Set(), // nomes de professores com "carga completa" a gravar
    metaCH: Number(localStorage.getItem(LS_META) || 0),
    tab: "atribuicao",
    readOnly: true,
    idToken: null,
    session: null,
    sessionExp: 0,
    userEmail: "",
    userName: "",
    isEditor: false,
    meuProfessor: "", // docente ligado ao e-mail do login (coluna Email da planilha)
    painelProf: null, // professor escolhido por um editor para ver o painel
    painelSim: null, // Ordem da disciplina em prévia na grade do painel
    painelSoSemConflito: false,
  };

  // Abas visíveis no modo somente leitura (as demais são só para editores).
  const VIEWER_TABS = new Set(["grade", "distribuicao", "acompanhar"]);
  // "Meu painel": professor reconhecido pelo e-mail vê o próprio; editores, qualquer um.
  const abaPermitida = (tab) =>
    state.isEditor || VIEWER_TABS.has(tab) || (tab === "painel" && !!state.meuProfessor);
  const abaPadrao = () => (state.meuProfessor && !state.isEditor ? "painel" : "distribuicao");

  // Endereço público do app, mostrado na aba Acompanhar. O QR code dessa aba é
  // a imagem estática qr-app.svg: se este endereço mudar, gere o SVG de novo.
  const APP_URL = "https://1moi6.github.io/atribuicao/";

  // Paleta da grade: tons verdes e azuis alternados para distinguir
  // disciplinas diferentes numa mesma grade de professor.
  const GRADE_CORES = [
    "#449969", "#0054a8", "#3a7754", "#0147ad", "#2a6845",
    "#11589a", "#40875f", "#0050cb", "#1e4831", "#3061a6",
  ];

  const GOOGLE_G_SVG =
    '<svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">' +
    '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
    '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
    '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
    '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>' +
    "</svg>";

  const $ = (sel) => document.querySelector(sel);
  const el = (tag, cls, html) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  };
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // ---------- Helpers de dados ----------
  const disciplinasDoProf = (nome) => state.disciplinas.filter((d) => (d["Professor(a)"] || "") === nome);
  const chDoProf = (nome) =>
    disciplinasDoProf(nome).reduce((s, d) => s + (Number(d.CH) || 0), 0);
  const livres = () => state.disciplinas.filter((d) => !(d["Professor(a)"] || "").trim());
  const discPorOrdem = (ordem) => state.disciplinas.find((d) => d.Ordem === Number(ordem));
  const profPorNome = (nome) => state.professores.find((p) => p.Docentes === nome);
  // Disciplinas do professor que chocam de horário com d.
  const conflitosCom = (prof, d) =>
    disciplinasDoProf(prof).filter((x) => x.Ordem !== d.Ordem && Logic.conflita(x.Horario, d.Horario));
  // Linha de detalhes de uma disciplina nas listas da Atribuição: curso · horário · CH.
  const metaDisc = (d) =>
    [d.Curso, d.Horario || "sem horário", d.CH !== "" ? d.CH + "h" : ""].filter(Boolean).map(esc).join(" · ");
  // Professor que declarou a carga horária completa: fica indisponível para novas atribuições.
  const cargaCompleta = (nome) => !!(profPorNome(nome) || {}).CargaCompleta;
  const pendentes = () => state.dirty.size + state.dirtyProf.size;
  // Conta as mudanças locais (edições e salvamentos). Uma leitura da planilha
  // que começou antes de uma delas pode vir sem ela, e é descartada.
  let geracao = 0;

  // ---------- Atribuição ----------
  function atribuir(ordem, professor) {
    const d = discPorOrdem(ordem);
    if (!d) return;
    d["Professor(a)"] = professor;
    state.dirty.add(Number(ordem));
    geracao++;
    refreshChrome();
    render();
    scheduleSave();
  }
  function desatribuir(ordem) {
    const d = discPorOrdem(ordem);
    if (!d) return;
    d["Professor(a)"] = "";
    state.dirty.add(Number(ordem));
    geracao++;
    refreshChrome();
    render();
    scheduleSave();
  }

  function setCargaCompleta(nome, completa) {
    const p = profPorNome(nome);
    if (!p) return;
    p.CargaCompleta = !!completa;
    state.dirtyProf.add(nome);
    geracao++;
    refreshChrome();
    render();
    scheduleSave();
  }

  // ---------- Persistência ----------
  let lastSig = "";
  function sigOf(data) {
    const disc = data.disciplinas;
    return (
      disc.length + "#" + disc.map((d) => d.Ordem + ":" + (d["Professor(a)"] || "")).join("|") +
      "#" + data.professores.map((p) => p.Docentes + ":" + (p.CargaCompleta ? 1 : 0)).join("|")
    );
  }

  // carregar(silent): silent=true é a atualização automática (acompanhamento
  // ao vivo) — não interrompe quem está editando e só re-renderiza se mudou.
  async function carregar(silent) {
    if (!silent) setStatus("…", "");
    try {
      const gen = geracao;
      const data = await Store.fetchFromSheet();
      // Não atropela edição em andamento, nem usa leitura anterior a uma mudança local.
      if (silent && (pendentes() || gen !== geracao)) return;
      const sig = sigOf(data);
      const changed = sig !== lastSig;
      if (silent && !changed) return; // nada novo salvo na planilha
      state.disciplinas = data.disciplinas;
      state.professores = data.professores;
      lastSig = sig;
      state.dirty.clear();
      state.dirtyProf.clear();
      refreshChrome();
      render();
      if (!silent) toast("Dados carregados do Drive.", "ok");
      else toast("Distribuição atualizada.", "");
    } catch (e) {
      if (!silent) {
        setStatus("offline", "err");
        toast("Não foi possível carregar: " + e.message, "err");
        render();
      }
    }
  }

  // Acompanhamento ao vivo: puxa a planilha periodicamente. Pausa quando há
  // edição pendente, quando a aba está oculta ou um modal está aberto.
  const REFRESH_MS = 30000;
  function startAutoRefresh() {
    setInterval(() => {
      if (!Store.getConfig().endpoint) return;
      if (document.hidden) return;
      if (pendentes()) return;
      carregar(true);
    }, REFRESH_MS);
  }

  // Salvamento automático: junta as edições feitas em sequência (debounce) e
  // grava em segundo plano, sem travar a interface. O botão Salvar continua
  // como recurso manual — útil para tentar de novo se um auto-save falhar.
  const AUTOSAVE_MS = 1200;
  let saveTimer = null;
  let saving = false;

  function scheduleSave() {
    if (!state.isEditor || !pendentes()) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => salvar({ auto: true }), AUTOSAVE_MS);
  }

  // Indicador discreto ao lado do botão: "Salvando…" / "Salvo" / "Erro".
  let saveStateTimer = null;
  function setSaveState(kind) {
    const el = $("#save-state");
    if (!el) return;
    clearTimeout(saveStateTimer);
    const map = { saving: "Salvando…", saved: "Salvo ✓", err: "Erro ao salvar" };
    if (!kind) return el.classList.add("hidden");
    el.textContent = map[kind] || "";
    el.className = "save-state " + kind;
    if (kind === "saved") saveStateTimer = setTimeout(() => setSaveState(null), 2000);
  }

  async function salvar(opts) {
    const auto = !!(opts && opts.auto);
    if (!pendentes()) return auto || toast("Nada a salvar.", "");
    if (!state.isEditor) return auto || toast("Faça login com uma conta autorizada para salvar.", "err");
    if (saving) return scheduleSave(); // já há um envio em curso; grava o resto depois
    const cred = credencial();
    if (!cred) return sessaoExpirada();

    // Snapshot do que será enviado: edições que chegarem durante o request
    // permanecem pendentes e vão no próximo ciclo (não são apagadas por engano).
    const assignments = Array.from(state.dirty).map((ordem) => ({
      ordem,
      professor: (discPorOrdem(ordem)["Professor(a)"] || ""),
    }));
    const professores = Array.from(state.dirtyProf).map((nome) => ({
      docente: nome,
      cargaCompleta: cargaCompleta(nome),
    }));

    saving = true;
    clearTimeout(saveTimer);
    setSaveState("saving");
    let ok = false;
    try {
      await Store.save({ assignments, professores }, cred);
      ok = true;
      geracao++;
      // Remove só o que foi salvo e não mudou de novo durante o envio.
      assignments.forEach((a) => {
        const d = discPorOrdem(a.ordem);
        if (!d || (d["Professor(a)"] || "") === a.professor) state.dirty.delete(a.ordem);
      });
      professores.forEach((p) => {
        if (cargaCompleta(p.docente) === p.cargaCompleta) state.dirtyProf.delete(p.docente);
      });
      refreshChrome();
      setSaveState("saved");
      if (!auto) toast("Alterações salvas no Drive.", "ok");
    } catch (e) {
      setSaveState("err");
      if (e.auth) sessaoExpirada();
      else toast("Falha ao salvar: " + e.message + " (clique em Salvar para tentar de novo)", "err");
    } finally {
      saving = false;
      // Edições surgidas durante o envio. Após uma falha não reagenda: tentar
      // de novo sozinho repetiria o erro em laço; a próxima edição ou o botão
      // Salvar disparam outra tentativa.
      if (ok && pendentes()) scheduleSave();
    }
  }

  // ↻: grava o que estiver pendente antes de recarregar, para não perder nada.
  async function recarregar() {
    if (pendentes()) {
      await salvar();
      if (pendentes()) {
        if (logado()) toast("Há alterações não salvas: não recarreguei para não perdê-las.", "err");
        return;
      }
    }
    carregar();
  }

  // ---------- Chrome (status, badges, semestre) ----------
  function setStatus(txt, cls) {
    const p = $("#status-conn");
    p.textContent = txt;
    p.className = "status-pill" + (cls ? " " + cls : "");
  }
  function refreshChrome() {
    state.readOnly = !state.isEditor;
    const dc = $("#dirty-count");
    dc.textContent = pendentes();
    dc.classList.toggle("hidden", pendentes() === 0);
    $("#btn-save").classList.toggle("hidden", !state.isEditor);
    // O link da planilha não é segredo (está no config.js), mas quem só acompanha não precisa dele.
    $("#menu-planilha").classList.toggle("hidden", !(state.isEditor && $("#link-planilha").href));

    // Quem não é editor vê só as abas de leitura (e o próprio painel, se for professor).
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("hidden", !abaPermitida(t.dataset.tab)));
    $('.tab[data-tab="painel"]').textContent = state.meuProfessor ? "Meu painel" : "Painel do professor";
    if (!abaPermitida(state.tab)) state.tab = abaPadrao();
    setActiveTab(state.tab);

    if (state.disciplinas.length) {
      if (state.isEditor && !logado()) setStatus("login expirado", "err");
      else if (state.isEditor) setStatus("editor", "ok");
      else if (state.meuProfessor) setStatus("professor", "ok");
      else setStatus("somente leitura", "ro");
    }
    $("#semestre-label").textContent = "";
  }

  // ---------- Render dispatcher ----------
  let plistScroll = 0; // rolagem da lista de professores, preservada entre renders
  function render() {
    const view = $("#view");
    // O QR code não depende dos dados: mostra mesmo se a planilha não carregou, e
    // não é redesenhado pela atualização automática (sairia da tela cheia).
    if (state.tab === "acompanhar") {
      if (!view.querySelector(".qr-card")) {
        view.innerHTML = "";
        renderAcompanhar(view);
      }
      return;
    }
    const listaAntiga = view.querySelector(".plist");
    if (listaAntiga) plistScroll = listaAntiga.scrollTop;
    view.innerHTML = "";
    if (!state.disciplinas.length) return renderEmpty(view);
    // Salvaguarda: fora as abas de leitura (e o painel do professor), o resto é só para editores.
    if (!abaPermitida(state.tab)) state.tab = abaPadrao();
    ({
      atribuicao: renderAtribuicao,
      grade: renderGrade,
      conflitos: renderConflitos,
      dashboard: renderDashboard,
      distribuicao: renderDistribuicao,
      painel: renderPainel,
      acompanhar: renderAcompanhar,
    }[state.tab] || renderDistribuicao)(view);
    const lista = view.querySelector(".plist");
    if (lista) lista.scrollTop = plistScroll;
  }

  function renderEmpty(view) {
    const c = el("div", "empty-state");
    c.innerHTML =
      '<div class="big">📚</div><h2>Nenhum dado carregado</h2>' +
      '<p class="muted">Não foi possível ler a planilha agora. Verifique a conexão e tente novamente.</p>';
    const b = el("button", "btn btn-primary", "Recarregar");
    b.onclick = () => carregar();
    c.appendChild(b);
    view.appendChild(c);
  }

  // ---------- View: Atribuição ----------
  function renderAtribuicao(view) {
    const wrap = el("div", "grid-2");

    // Coluna esquerda: professores com carga
    const left = el("div", "card");
    left.appendChild(el("h2", null, "Professores"));
    const ul = el("ul", "plist");
    state.professores.forEach((p) => {
      const cls = [state.selProf === p.Docentes ? "sel" : "", p.CargaCompleta ? "completa" : ""];
      const li = el("li", cls.filter(Boolean).join(" "));
      const n = disciplinasDoProf(p.Docentes).length;
      if (p.CargaCompleta) li.title = "Carga horária completa: indisponível para novas atribuições";
      li.innerHTML =
        `<span class="nome">${esc(p.Docentes)}</span>` +
        `<span class="pinfo">${p.CargaCompleta ? '<span class="tag ok">completa</span>' : ""}` +
        `<span class="ch">${chDoProf(p.Docentes)}h · ${n}</span></span>`;
      li.onclick = () => {
        state.selProf = p.Docentes;
        state.selDiscOrdem = null;
        render();
      };
      ul.appendChild(li);
    });
    left.appendChild(ul);
    wrap.appendChild(left);

    // Coluna direita
    const right = el("div", "card");
    if (!state.selProf) {
      right.innerHTML = '<p class="muted">Selecione um professor para atribuir disciplinas.</p>';
      wrap.appendChild(right);
      view.appendChild(wrap);
      return;
    }

    right.appendChild(
      el("h2", null, `${esc(state.selProf)} — ${chDoProf(state.selProf)}h atribuídas`)
    );

    const completa = cargaCompleta(state.selProf);
    const chk = el("label", "check");
    chk.innerHTML =
      `<input type="checkbox" ${completa ? "checked" : ""}> ` +
      "Carga horária completa (indisponível para novas atribuições)";
    const nomeSel = state.selProf;
    chk.querySelector("input").onchange = (e) => setCargaCompleta(nomeSel, e.target.checked);
    right.appendChild(chk);

    // Já atribuídas
    const atrib = disciplinasDoProf(state.selProf);
    right.appendChild(el("label", null, "Disciplinas atribuídas"));
    if (!atrib.length) {
      right.appendChild(el("p", "muted", "Nenhuma disciplina atribuída."));
    } else {
      atrib.forEach((d) => {
        const item = el("div", "disc-item");
        item.innerHTML =
          `<div><b>${d.Ordem} · ${esc(d.Disciplina)}</b>` +
          `<div class="meta">${metaDisc(d)}</div></div>`;
        const btn = el("button", "btn", "Remover");
        btn.onclick = () => desatribuir(d.Ordem);
        item.appendChild(btn);
        right.appendChild(item);
      });
    }

    // Atribuir nova (destaca sem conflito)
    right.appendChild(el("div", "modal-sep"));
    right.appendChild(el("label", null, "Atribuir disciplina livre"));
    if (completa) {
      right.appendChild(
        el(
          "p",
          "muted",
          "Professor indisponível: declarou a carga horária completa. " +
            "Desmarque a opção acima para atribuir novas disciplinas."
        )
      );
      wrap.appendChild(right);
      view.appendChild(wrap);
      return;
    }
    const semConf = new Set(
      Logic.disciplinasLivresSemConflito(state.disciplinas, state.selProf).map((d) => d.Ordem)
    );
    const livresList = livres().sort((a, b) => a.Ordem - b.Ordem);
    if (!livresList.length) {
      right.appendChild(el("p", "muted", "Não há disciplinas livres."));
    }
    livresList.forEach((d) => {
      const ok = semConf.has(d.Ordem);
      const item = el("div", "disc-item" + (ok ? " livre-ok" : ""));
      item.innerHTML =
        `<div><b>${d.Ordem} · ${esc(d.Disciplina)}</b>` +
        `<div class="meta">${metaDisc(d)}</div></div>`;
      const rowbtn = el("div", "row");
      rowbtn.appendChild(el("span", "tag " + (ok ? "ok" : "conf"), ok ? "sem conflito" : "conflita"));
      const prev = el("button", "btn", "Prever");
      prev.onclick = () => {
        state.selDiscOrdem = d.Ordem;
        state.tab = "grade";
        setActiveTab("grade");
        render();
      };
      const add = el("button", "btn btn-primary", "Atribuir");
      add.onclick = () => atribuir(d.Ordem, state.selProf);
      rowbtn.appendChild(prev);
      rowbtn.appendChild(add);
      item.appendChild(rowbtn);
      right.appendChild(item);
    });

    wrap.appendChild(right);
    view.appendChild(wrap);
  }

  // ---------- View: Grade ----------
  function renderGrade(view) {
    const card = el("div", "card");
    const bar = el("div", "row");
    bar.style.marginBottom = "14px";
    bar.appendChild(el("label", null, "Professor:"));
    const sel = el("select");
    sel.style.maxWidth = "320px";
    sel.innerHTML =
      '<option value="">— selecione —</option>' +
      state.professores
        .map(
          (p) =>
            `<option value="${esc(p.Docentes)}" ${p.Docentes === state.selProf ? "selected" : ""}>` +
            `${esc(p.Docentes)}${p.CargaCompleta ? " (carga completa)" : ""}</option>`
        )
        .join("");
    sel.onchange = () => {
      state.selProf = sel.value || null;
      render();
    };
    bar.appendChild(sel);

    // Seletor de disciplina para simular/checar choque com a grade do professor.
    bar.appendChild(el("label", null, "Simular disciplina:"));
    const dsel = el("select");
    dsel.style.maxWidth = "340px";
    dsel.innerHTML =
      '<option value="">— nenhuma —</option>' +
      state.disciplinas
        .slice()
        .sort((a, b) => a.Ordem - b.Ordem)
        .map(
          (d) =>
            `<option value="${d.Ordem}" ${state.selDiscOrdem === d.Ordem ? "selected" : ""}>${d.Ordem} - ${esc(d.Disciplina)}</option>`
        )
        .join("");
    dsel.onchange = () => {
      state.selDiscOrdem = dsel.value ? Number(dsel.value) : null;
      render();
    };
    bar.appendChild(dsel);
    card.appendChild(bar);

    if (!state.selProf) {
      card.appendChild(el("p", "muted", "Selecione um professor para ver a grade."));
      view.appendChild(card);
      return;
    }

    let simulada = null;
    if (state.selDiscOrdem) {
      const d = discPorOrdem(state.selDiscOrdem);
      if (d && (d["Professor(a)"] || "") !== state.selProf) simulada = d;
    }
    // Resumo do choque da disciplina simulada com a grade atual do professor.
    if (state.selDiscOrdem) {
      const d = discPorOrdem(state.selDiscOrdem);
      const box = el("div", "row");
      box.style.marginBottom = "12px";
      if (d && (d["Professor(a)"] || "") === state.selProf) {
        box.appendChild(el("span", "tag ok", "Já atribuída a este professor — " + esc(d.Disciplina)));
      } else if (d) {
        const choque = conflitosCom(state.selProf, d).length > 0;
        box.appendChild(
          el(
            "span",
            "tag " + (choque ? "conf" : "ok"),
            (choque ? "⚠ Choque de horário" : "✓ Sem choque") + " — " + esc(d.Disciplina)
          )
        );
      }
      card.appendChild(box);
    }

    card.appendChild(montarGrade(state.selProf, simulada));
    view.appendChild(card);
  }

  // Grade semanal de um professor, com uma disciplina simulada opcional, e a
  // lista de conflitos de horário. Usada nas abas Grade e Meu painel.
  function montarGrade(prof, simulada) {
    const box = el("div", "grade-bloco");
    const { grid, mapa, conflitos } = Logic.buildSchedule(disciplinasDoProf(prof), simulada);

    // Cor estável por disciplina: cada disciplina da grade recebe um tom
    // (verde/azul alternados) para diferenciá-las visualmente.
    const corPorDisciplina = {};
    {
      const nomesDisc = new Set();
      disciplinasDoProf(prof).forEach((d) => nomesDisc.add(d.Disciplina || "Desconhecida"));
      if (simulada) nomesDisc.add(simulada.Disciplina || "Desconhecida");
      Array.from(nomesDisc)
        .sort()
        .forEach((nome, i) => {
          corPorDisciplina[nome] = GRADE_CORES[i % GRADE_CORES.length];
        });
    }

    const wrap = el("div", "grade-wrap");
    const t = el("table", "grade");
    let head = "<tr><th>Hora</th>" + Logic.DAYS.map((d) => `<th>${d}</th>`).join("") + "</tr>";
    // Exibe o nome no centro de cada bloco contíguo da disciplina:
    // localiza a linha do meio de cada sequência (por dia) e marca-a com o rótulo.
    const rotulo = {};
    Logic.DAYS.forEach((dia) => {
      const slots = Logic.TIME_SLOTS;
      let i = 0;
      while (i < slots.length) {
        if (grid[slots[i]][dia] === 1) {
          const nome = mapa[dia + "|" + slots[i]][0];
          let j = i;
          while (
            j + 1 < slots.length &&
            grid[slots[j + 1]][dia] === 1 &&
            mapa[dia + "|" + slots[j + 1]][0] === nome
          ) j++;
          rotulo[dia + "|" + slots[Math.floor((i + j) / 2)]] = nome;
          i = j + 1;
        } else i++;
      }
    });

    // Slot totalmente em pausa = sem aula em nenhum dia.
    const slotTotalPausa = (hora) => Logic.DAYS.every((dia) => grid[hora][dia] < 0);

    let body = "";
    const slots = Logic.TIME_SLOTS;
    for (let i = 0; i < slots.length; i++) {
      const hora = slots[i];
      // Colapsa sequências de pausa total numa única barra fina.
      if (slotTotalPausa(hora)) {
        let j = i;
        while (j + 1 < slots.length && slotTotalPausa(slots[j + 1])) j++;
        const fim = slots[j + 1] || "23:30";
        body +=
          `<tr class="pausa-row" title="Intervalo ${hora}–${fim}"><td class="hora"></td>` +
          Logic.DAYS.map(() => `<td class="cell-pausa"></td>`).join("") +
          `</tr>`;
        i = j;
        continue;
      }
      body += `<tr><td class="hora">${hora}</td>`;
      Logic.DAYS.forEach((dia) => {
        const v = grid[hora][dia];
        const nomes = mapa[dia + "|" + hora];
        const title = nomes.length ? ` title="${esc(nomes.join(", "))}"` : "";
        let cls = "cell-0", txt = "", style = "";
        if (v < 0) cls = "cell-pausa";
        else if (v === 1) {
          cls = "cell-1";
          const cor = corPorDisciplina[nomes[0]];
          if (cor) style = ` style="background:${cor}"`;
          const nome = rotulo[dia + "|" + hora];
          if (nome) txt = `<span class="cell-nome">${esc(nome)}</span>`;
        } else if (v >= 2) { cls = "cell-2"; txt = v; }
        body += `<td class="${cls}"${style}${title}>${txt}</td>`;
      });
      body += "</tr>";
    }
    t.innerHTML = head + body;
    wrap.appendChild(t);
    box.appendChild(wrap);

    if (conflitos.length) {
      box.appendChild(el("div", "modal-sep"));
      box.appendChild(el("h2", null, `⚠ ${conflitos.length} conflito(s) de horário`));
      const tw = el("div", "table-wrap");
      const ct = el("table", "data");
      ct.innerHTML =
        "<tr><th>Dia</th><th>Hora</th><th>Disciplinas</th></tr>" +
        conflitos.map((c) => `<tr><td>${c.dia}</td><td>${c.hora}</td><td class="sem-prof">${esc(c.disciplinas.join(", "))}</td></tr>`).join("");
      tw.appendChild(ct);
      box.appendChild(tw);
    }
    return box;
  }

  // ---------- View: Meu painel (professor) ----------
  // Só leitura: a grade do professor, as disciplinas dele e as livres, cada uma
  // dizendo se choca com o que ele já tem (e com quais), com prévia na grade.
  function renderPainel(view) {
    const proprio = state.meuProfessor && !state.isEditor;
    const prof = proprio ? state.meuProfessor : state.painelProf || state.meuProfessor || "";
    const wrap = el("div", "painel");

    const topo = el("div", "card");
    if (!proprio) {
      // Editor: escolhe de quem ver o painel (é o que o professor vê).
      const bar = el("div", "row");
      bar.style.marginBottom = "12px";
      bar.appendChild(el("label", null, "Ver o painel de:"));
      const sel = el("select");
      sel.style.maxWidth = "340px";
      sel.innerHTML =
        '<option value="">— selecione —</option>' +
        state.professores
          .map((p) => `<option value="${esc(p.Docentes)}" ${p.Docentes === prof ? "selected" : ""}>${esc(p.Docentes)}</option>`)
          .join("");
      sel.onchange = () => {
        state.painelProf = sel.value || null;
        state.painelSim = null;
        render();
      };
      bar.appendChild(sel);
      topo.appendChild(bar);
    }
    if (!prof) {
      topo.appendChild(el("p", "muted", "Selecione um professor para ver o painel dele."));
      wrap.appendChild(topo);
      view.appendChild(wrap);
      return;
    }
    if (!profPorNome(prof)) {
      topo.appendChild(
        el("p", "muted", `“${esc(prof)}” não está na lista de professores deste semestre.`)
      );
      wrap.appendChild(topo);
      view.appendChild(wrap);
      return;
    }

    const minhas = disciplinasDoProf(prof).sort((a, b) => a.Ordem - b.Ordem);
    const completa = cargaCompleta(prof);
    const livresProf = livres().sort((a, b) => a.Ordem - b.Ordem);
    const choques = new Map(livresProf.map((d) => [d.Ordem, conflitosCom(prof, d)]));
    const nSem = livresProf.filter((d) => !choques.get(d.Ordem).length).length;

    topo.appendChild(el("h2", "painel-nome", esc(prof)));
    const resumo = el("div", "painel-resumo");
    const item = (val, lbl) => `<div><b>${val}</b><span>${lbl}</span></div>`;
    resumo.innerHTML =
      item(chDoProf(prof) + "h", "atribuídas") +
      item(minhas.length, minhas.length === 1 ? "disciplina" : "disciplinas") +
      (completa ? "" : item(nSem, "livres sem conflito"));
    topo.appendChild(resumo);
    if (completa) topo.appendChild(el("p", "aviso-completa", "✓ Carga horária completa: sem novas atribuições."));
    wrap.appendChild(topo);

    // Grade, com a prévia de uma disciplina livre
    const sim = state.painelSim ? discPorOrdem(state.painelSim) : null;
    const simulada = sim && !(sim["Professor(a)"] || "").trim() ? sim : null;
    const gradeCard = el("div", "card");
    gradeCard.id = "painel-grade";
    gradeCard.appendChild(el("h2", null, "Grade semanal"));
    if (simulada) {
      const conf = conflitosCom(prof, simulada);
      const bar = el("div", "row");
      bar.style.marginBottom = "12px";
      bar.appendChild(
        el(
          "span",
          "tag " + (conf.length ? "conf" : "ok"),
          (conf.length ? "⚠ Prévia com choque" : "✓ Prévia sem choque") + " — " + esc(simulada.Disciplina)
        )
      );
      const tirar = el("button", "btn", "Tirar prévia");
      tirar.onclick = () => {
        state.painelSim = null;
        render();
      };
      bar.appendChild(tirar);
      gradeCard.appendChild(bar);
    }
    if (minhas.length || simulada) gradeCard.appendChild(montarGrade(prof, simulada));
    else gradeCard.appendChild(el("p", "muted", "Nenhuma disciplina atribuída ainda."));
    wrap.appendChild(gradeCard);

    // Disciplinas atribuídas
    const atrib = el("div", "card");
    atrib.appendChild(el("h2", null, "Disciplinas atribuídas"));
    if (!minhas.length) atrib.appendChild(el("p", "muted", "Nenhuma ainda."));
    minhas.forEach((d) => {
      atrib.appendChild(
        el(
          "div",
          "disc-item",
          `<div><b>${d.Ordem} · ${esc(d.Disciplina)}</b><div class="meta">${metaDisc(d)}</div></div>`
        )
      );
    });
    wrap.appendChild(atrib);

    // Disciplinas livres, com conflito ou não
    if (!completa) {
      const liv = el("div", "card");
      liv.appendChild(el("h2", null, "Disciplinas livres"));
      const filtro = el("label", "check");
      filtro.innerHTML =
        `<input type="checkbox" ${state.painelSoSemConflito ? "checked" : ""}> ` +
        `Só as sem conflito (${nSem} de ${livresProf.length})`;
      filtro.querySelector("input").onchange = (e) => {
        state.painelSoSemConflito = e.target.checked;
        render();
      };
      liv.appendChild(filtro);
      const lista = livresProf.filter((d) => !state.painelSoSemConflito || !choques.get(d.Ordem).length);
      if (!lista.length) liv.appendChild(el("p", "muted", "Nenhuma disciplina livre aqui."));
      lista.forEach((d) => {
        const conf = choques.get(d.Ordem);
        const it = el("div", "disc-item" + (conf.length ? "" : " livre-ok"));
        it.innerHTML =
          `<div><b>${d.Ordem} · ${esc(d.Disciplina)}</b><div class="meta">${metaDisc(d)}</div>` +
          (conf.length
            ? `<div class="meta conf-com">choca com ${conf.map((x) => esc(x.Disciplina)).join(", ")}</div>`
            : "") +
          `</div>`;
        const acoes = el("div", "row");
        acoes.appendChild(el("span", "tag " + (conf.length ? "conf" : "ok"), conf.length ? "conflita" : "sem conflito"));
        const ver = el("button", "btn", state.painelSim === d.Ordem ? "Na grade ✓" : "Ver na grade");
        ver.onclick = () => {
          state.painelSim = d.Ordem;
          render();
          const g = $("#painel-grade");
          if (g) g.scrollIntoView({ behavior: "smooth", block: "start" });
        };
        acoes.appendChild(ver);
        it.appendChild(acoes);
        liv.appendChild(it);
      });
      wrap.appendChild(liv);
    }
    view.appendChild(wrap);
  }

  // ---------- View: Conflitos (matriz) ----------
  function renderConflitos(view) {
    const card = el("div", "card");
    card.appendChild(el("h2", null, "Matriz de conflitos entre disciplinas"));
    card.appendChild(
      el("p", "muted", "Vermelho = as duas disciplinas compartilham horário (não podem ir para o mesmo professor).")
    );
    const { ordens, nomes, matriz } = Logic.matrizConflitos(state.disciplinas);

    let pares = 0;
    for (let i = 0; i < ordens.length; i++)
      for (let j = i + 1; j < ordens.length; j++)
        if (matriz[ordens[i]][ordens[j]]) pares++;
    card.appendChild(el("p", null, `<b>${pares}</b> par(es) de disciplinas em conflito.`));

    const wrap = el("div", "matriz-wrap");
    const t = el("table", "matriz");
    let head = "<tr><th></th>" + ordens.map((o) => `<th title="${esc(nomes[o])}">${o}</th>`).join("") + "</tr>";
    let body = "";
    ordens.forEach((a) => {
      body += `<tr><th title="${esc(nomes[a])}">${a}</th>`;
      ordens.forEach((b) => {
        if (a === b) body += '<td class="m-diag"></td>';
        else {
          const conf = matriz[a][b];
          body += `<td class="${conf ? "m-conf" : "m-ok"}" title="${esc(nomes[a])} × ${esc(nomes[b])}"></td>`;
        }
      });
      body += "</tr>";
    });
    t.innerHTML = head + body;
    wrap.appendChild(t);
    card.appendChild(wrap);
    view.appendChild(card);
  }

  // ---------- View: Dashboard ----------
  function renderDashboard(view) {
    const total = state.disciplinas.length;
    const atribuidas = state.disciplinas.filter((d) => (d["Professor(a)"] || "").trim()).length;
    const semProf = total - atribuidas;
    const cobertura = total ? Math.round((atribuidas / total) * 100) : 0;
    const chTotal = state.disciplinas.reduce((s, d) => s + (Number(d.CH) || 0), 0);
    const comCarga = state.professores.filter((p) => chDoProf(p.Docentes) > 0).length;
    const completos = state.professores.filter((p) => p.CargaCompleta).length;

    // KPIs
    const kpis = el("div", "kpis");
    const mkKpi = (val, lbl, cls) => {
      const k = el("div", "kpi" + (cls ? " " + cls : ""));
      k.innerHTML = `<div class="val">${val}</div><div class="lbl">${lbl}</div>`;
      return k;
    };
    kpis.appendChild(mkKpi(total, "Disciplinas"));
    kpis.appendChild(mkKpi(atribuidas, "Atribuídas", "accent"));
    kpis.appendChild(mkKpi(semProf, "Sem professor", semProf ? "warn" : ""));
    kpis.appendChild(mkKpi(cobertura + "%", "Cobertura"));
    kpis.appendChild(mkKpi(comCarga + "/" + state.professores.length, "Professores com carga"));
    kpis.appendChild(mkKpi(completos + "/" + state.professores.length, "Com carga completa"));
    kpis.appendChild(mkKpi(chTotal + "h", "CH total"));
    view.appendChild(kpis);

    // Meta configurável
    const metaCard = el("div", "card");
    metaCard.appendChild(el("h2", null, "Carga horária por professor"));
    const metaRow = el("div", "row");
    metaRow.appendChild(el("label", null, "Meta de CH por professor (0 = escala pela maior carga):"));
    const metaInput = el("input");
    metaInput.type = "text";
    metaInput.style.maxWidth = "120px";
    metaInput.value = state.metaCH || 0;
    metaInput.onchange = () => {
      state.metaCH = Math.max(0, Number(metaInput.value) || 0);
      localStorage.setItem(LS_META, state.metaCH);
      render();
    };
    metaRow.appendChild(metaInput);
    metaCard.appendChild(metaRow);
    metaCard.appendChild(el("p", "muted", "Barra verde = professor declarou a carga horária completa."));

    const cargas = state.professores
      .map((p) => ({
        nome: p.Docentes,
        ch: chDoProf(p.Docentes),
        n: disciplinasDoProf(p.Docentes).length,
        completa: !!p.CargaCompleta,
      }))
      .sort((a, b) => b.ch - a.ch);
    const maxCH = Math.max(1, ...cargas.map((c) => c.ch));
    const ref = state.metaCH > 0 ? state.metaCH : maxCH;

    cargas.forEach((c) => {
      const row = el("div", "loadbar-row");
      row.appendChild(el("div", "loadbar-name", esc(c.nome)));
      const track = el("div", "loadbar-track");
      const fill = el("div", "loadbar-fill");
      const pct = Math.min(100, (c.ch / ref) * 100);
      fill.style.width = pct + "%";
      if (c.completa) fill.classList.add("completa");
      else if (state.metaCH > 0) {
        if (c.ch > state.metaCH) fill.classList.add("over");
        else if (c.ch < state.metaCH * 0.6) fill.classList.add("under");
      }
      track.appendChild(fill);
      row.appendChild(track);
      row.appendChild(el("div", "loadbar-val", `${c.ch}h · ${c.n} disc.`));
      metaCard.appendChild(row);
    });
    view.appendChild(metaCard);
  }

  // ---------- View: Acompanhar (QR code para projetar na reunião) ----------
  function renderAcompanhar(view) {
    const card = el("div", "card qr-card");
    card.innerHTML =
      "<h2>Acompanhe a distribuição pelo celular</h2>" +
      '<p class="muted">Aponte a câmera para o código. A página se atualiza sozinha ' +
      "conforme as disciplinas são atribuídas.</p>" +
      '<div class="qr-box"><img src="qr-app.svg" alt="QR code que abre ' + esc(APP_URL) + '" /></div>' +
      '<a class="qr-url" href="' + esc(APP_URL) + '">' + esc(APP_URL.replace(/^https:\/\//, "")) + "</a>";

    const acoes = el("div", "row qr-actions");
    const copiar = el("button", "btn", "Copiar link");
    copiar.onclick = () => {
      if (!navigator.clipboard) return toast("Não foi possível copiar. Copie o endereço acima.", "err");
      navigator.clipboard.writeText(APP_URL).then(
        () => toast("Link copiado.", "ok"),
        () => toast("Não foi possível copiar. Copie o endereço acima.", "err")
      );
    };
    const cheia = el("button", "btn btn-primary", "Tela cheia");
    cheia.onclick = () => {
      if (document.fullscreenElement) return document.exitFullscreen();
      const semTelaCheia = () => toast("O navegador não abriu a tela cheia. Tente F11.", "err");
      if (!card.requestFullscreen) return semTelaCheia();
      card.requestFullscreen().catch(semTelaCheia);
    };
    acoes.appendChild(copiar);
    acoes.appendChild(cheia);
    card.appendChild(acoes);
    view.appendChild(card);
  }

  // ---------- View: Distribuição (tabela) ----------
  function renderDistribuicao(view) {
    const card = el("div", "card");
    const bar = el("div", "row");
    const search = el("input");
    search.type = "search";
    search.placeholder = "Filtrar por disciplina, curso ou professor…";
    search.style.maxWidth = "360px";
    bar.appendChild(search);
    const onlySem = el("label");
    onlySem.style.margin = "0";
    onlySem.innerHTML = '<input type="checkbox" id="chk-sem"> Só sem professor';
    bar.appendChild(onlySem);
    card.appendChild(bar);

    const tw = el("div", "table-wrap");
    const t = el("table", "data");
    tw.appendChild(t);
    card.appendChild(tw);
    view.appendChild(card);

    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const semOnly = $("#chk-sem").checked;
      const rows = state.disciplinas
        .slice()
        .sort((a, b) => a.Ordem - b.Ordem)
        .filter((d) => {
          const prof = (d["Professor(a)"] || "").trim();
          if (semOnly && prof) return false;
          if (!q) return true;
          return (
            (d.Disciplina || "").toLowerCase().includes(q) ||
            (d.Curso || "").toLowerCase().includes(q) ||
            prof.toLowerCase().includes(q)
          );
        });
      t.innerHTML =
        "<tr><th>#</th><th>Curso</th><th>Disciplina</th><th>Horário</th><th>CH</th><th>Professor</th></tr>" +
        rows
          .map(
            (d) =>
              `<tr><td>${d.Ordem}</td><td>${esc(d.Curso)}</td><td>${esc(d.Disciplina)}</td>` +
              `<td>${esc(d.Horario)}</td><td>${d.CH}</td>` +
              (`<td class="${(d["Professor(a)"] || "").trim() ? "" : "sem-prof"}">${esc((d["Professor(a)"] || "").trim() || "— sem professor —")}</td>`) +
              "</tr>"
          )
          .join("");
    };
    search.oninput = draw;
    onlySem.querySelector("input").onchange = draw;
    draw();
  }

  // ---------- Tabs ----------
  function setActiveTab(tab) {
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  }

  // ---------- Login Google (GIS) ----------
  function decodeJwt(t) {
    try {
      const p = t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(decodeURIComponent(escape(atob(p))));
    } catch (e) {
      return {};
    }
  }

  function whenGoogleReady(cb, tries) {
    tries = tries || 0;
    if (window.google && google.accounts && google.accounts.id) return cb();
    if (tries > 60) return; // ~6s
    setTimeout(() => whenGoogleReady(cb, tries + 1), 100);
  }

  function initGoogleSignIn() {
    const { clientId } = Store.getConfig();
    const btn = $("#gsi-btn");
    btn.innerHTML = "";
    if (!clientId) return;
    whenGoogleReady(() => {
      try {
        google.accounts.id.initialize({
          client_id: clientId,
          callback: onGoogleCredential,
          use_fedcm_for_prompt: true,
        });
        // Botão próprio "G Login" — o botão oficial do Google não permite rótulo livre.
        const b = el("button", "btn login-btn");
        b.innerHTML = GOOGLE_G_SVG + "<span>Login</span>";
        b.onclick = () =>
          google.accounts.id.prompt((n) => {
            if (n.isNotDisplayed() || n.isSkippedMoment()) {
              toast("Não foi possível abrir o login do Google. Tente novamente.", "err");
            }
          });
        btn.appendChild(b);
      } catch (e) {
        toast("Falha ao iniciar o login Google: " + e.message, "err");
      }
    });
  }

  // ---------- Sessão de edição ----------
  const logado = () => !!(state.idToken || state.session);

  // Credencial para gravar: a sessão longa ou, num Code.gs antigo, o ID token.
  function credencial() {
    if (state.session && state.sessionExp > Date.now()) return { session: state.session };
    if (state.idToken) return { idToken: state.idToken };
    return null;
  }

  function guardarSessao() {
    localStorage.setItem(
      LS_SESSION,
      JSON.stringify({
        session: state.session,
        exp: state.sessionExp,
        email: state.userEmail,
        name: state.userName,
        editor: state.isEditor,
        professor: state.meuProfessor,
      })
    );
  }
  function esquecerSessao() {
    state.session = null;
    state.sessionExp = 0;
    localStorage.removeItem(LS_SESSION);
  }

  // Ao abrir o app, retoma a sessão guardada se ainda valer (com o papel que
  // tinha, para já abrir na aba certa) e confere com o servidor em seguida.
  function restaurarSessao() {
    let s = null;
    try {
      s = JSON.parse(localStorage.getItem(LS_SESSION) || "null");
    } catch (e) {}
    if (!s || !s.session || !(s.exp > Date.now())) return esquecerSessao();
    state.session = s.session;
    state.sessionExp = s.exp;
    state.userEmail = s.email || "";
    state.userName = s.name || s.email || "";
    state.isEditor = s.editor === undefined ? true : !!s.editor; // sessões antigas eram só de editores
    state.meuProfessor = s.professor || "";
    if (state.meuProfessor && !state.isEditor) state.tab = "painel";
    validarSessao();
  }
  async function validarSessao() {
    const antes = state.isEditor + "|" + state.meuProfessor;
    try {
      const who = await Store.whoamiSession(state.session);
      state.isEditor = who.canWrite;
      state.meuProfessor = who.professor;
      if (state.isEditor || state.meuProfessor) guardarSessao();
      else {
        esquecerSessao(); // saiu da lista de editores e de professores
        state.userEmail = state.userName = "";
      }
    } catch (e) {
      if (!e.auth) return; // sem rede: mantém; o servidor confere de novo ao salvar
      esquecerSessao();
      state.isEditor = false;
      state.meuProfessor = "";
      state.userEmail = state.userName = "";
      toast("Sua sessão expirou. Clique em Login para entrar de novo.", "", 6000);
    }
    if (antes === state.isEditor + "|" + state.meuProfessor && logado()) return; // nada mudou
    updateAuthUI();
    refreshChrome();
    render();
  }

  // Login vencido: mantém as alterações pendentes e a tela atual, mostra o
  // botão de login e grava as pendências assim que a pessoa entrar de novo.
  function sessaoExpirada() {
    state.idToken = null;
    esquecerSessao();
    updateAuthUI();
    refreshChrome();
    toast(
      "Seu login expirou. Clique em Login para entrar de novo: " +
        (pendentes() ? "as alterações pendentes serão salvas em seguida." : "nada foi perdido."),
      "err",
      9000
    );
  }

  async function onGoogleCredential(resp) {
    state.idToken = resp.credential;
    const p = decodeJwt(resp.credential);
    state.userEmail = p.email || "";
    state.userName = p.given_name || (p.name ? p.name.split(" ")[0] : "") || state.userEmail;
    state.isEditor = false;
    state.meuProfessor = "";
    let erroLogin = null;
    try {
      if (Store.getConfig().endpoint) {
        const who = await Store.whoami(state.idToken);
        state.userEmail = who.email || state.userEmail;
        state.isEditor = who.canWrite;
        state.meuProfessor = who.professor;
        if (who.session) {
          state.session = who.session;
          state.sessionExp = who.sessionExp;
          guardarSessao();
        }
      }
    } catch (e) {
      erroLogin = e;
    }
    if (state.meuProfessor && !state.isEditor) {
      state.tab = "painel"; // o professor entra direto no próprio painel
      setActiveTab(state.tab);
    }
    updateAuthUI();
    refreshChrome();
    render();
    const quem = state.userName || state.userEmail;
    if (erroLogin) toast("Login: " + erroLogin.message, "err");
    else if (state.isEditor) toast("Editor: " + quem, "ok");
    else if (state.meuProfessor) toast("Bem-vindo(a), " + quem + "!", "ok");
    else toast("Somente leitura: " + state.userEmail + " não está na lista de professores.", "", 6000);
    if (state.isEditor && pendentes()) scheduleSave(); // pendências de antes do login vencer
  }

  function logout() {
    state.idToken = null;
    esquecerSessao();
    state.userEmail = "";
    state.userName = "";
    state.isEditor = false;
    state.meuProfessor = "";
    state.painelProf = state.painelSim = null;
    try {
      google.accounts.id.disableAutoSelect();
    } catch (e) {}
    updateAuthUI();
    refreshChrome();
    render();
  }

  function updateAuthUI() {
    const signed = logado();
    $("#gsi-btn").classList.toggle("hidden", signed);
    $("#user-chip").classList.toggle("hidden", !signed);
    const papel = state.isEditor ? " · editor" : state.meuProfessor ? " · professor" : " · leitura";
    $("#user-email").textContent = (state.userName || state.userEmail) + papel;
  }

  // ---------- Toast ----------
  let toastTimer = null;
  function toast(msg, type, ms) {
    const t = $("#toast");
    t.textContent = msg;
    t.className = "toast" + (type ? " " + type : "");
    t.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), ms || 3200);
  }

  // ---------- Tema ----------
  function applyTheme(theme) {
    if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme);
    else document.documentElement.removeAttribute("data-theme");
  }
  function toggleTheme() {
    const cur = localStorage.getItem(LS_THEME) || "auto";
    const next = cur === "auto" ? "dark" : cur === "dark" ? "light" : "auto";
    localStorage.setItem(LS_THEME, next);
    applyTheme(next);
    toast("Tema: " + next, "");
  }

  // ---------- Wiring ----------
  function init() {
    applyTheme(localStorage.getItem(LS_THEME) || "auto");

    document.querySelectorAll(".tab").forEach((b) => {
      b.onclick = () => {
        state.tab = b.dataset.tab;
        setActiveTab(state.tab);
        render();
      };
    });

    $("#btn-reload").onclick = recarregar;
    $("#btn-save").onclick = () => salvar();
    $("#btn-theme").onclick = toggleTheme;
    $("#btn-logout").onclick = logout;

    // Export menu
    const menu = $("#export-menu");
    $("#btn-export").onclick = (e) => {
      const r = e.target.getBoundingClientRect();
      menu.style.top = r.bottom + 6 + "px";
      menu.style.right = window.innerWidth - r.right + "px";
      menu.classList.toggle("hidden");
    };
    document.addEventListener("click", (e) => {
      if (!menu.contains(e.target) && e.target.id !== "btn-export") menu.classList.add("hidden");
    });
    menu.querySelectorAll("button").forEach((b) => {
      b.onclick = () => {
        menu.classList.add("hidden");
        if (!state.disciplinas.length) return toast("Nada para exportar.", "err");
        const exp = b.dataset.exp;
        if (exp === "xlsx") Exporter.exportarXlsx(state.disciplinas, state.professores, "Encargos.xlsx");
        else if (exp === "csv") Exporter.exportarCsv(state.disciplinas, "disciplinas.csv");
        else if (exp === "pdf") Exporter.exportarPdf();
      };
    });

    // "Abrir planilha" no mesmo menu: só para editores (refreshChrome), e só se
    // config.js tiver sheetUrl.
    const sheetUrl = (window.APP_CONFIG && window.APP_CONFIG.sheetUrl) || "";
    if (sheetUrl) $("#link-planilha").href = sheetUrl;
    $("#link-planilha").onclick = () => menu.classList.add("hidden");

    // Avisa antes de fechar/recarregar a página com alterações não salvas.
    window.addEventListener("beforeunload", (e) => {
      if (!pendentes()) return;
      e.preventDefault();
      e.returnValue = "";
    });

    // Altura da barra do topo, para a lista de professores grudar logo abaixo dela.
    const topo = $(".topbar");
    const ajustaTopo = () => document.documentElement.style.setProperty("--topbar-h", topo.offsetHeight + "px");
    ajustaTopo();
    if (window.ResizeObserver) new ResizeObserver(ajustaTopo).observe(topo);

    restaurarSessao();
    updateAuthUI();
    initGoogleSignIn();
    refreshChrome();
    if (Store.getConfig().endpoint) carregar();
    else render();
    startAutoRefresh();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
