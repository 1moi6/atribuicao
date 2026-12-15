/*
 * sheets.js — cliente do Apps Script Web App + parsing/serialização CSV.
 * Persistência: GET carrega { disciplinas, professores } (leitura pública);
 * POST grava atribuições e a "carga completa" dos professores, autenticado
 * pelo login Google (ID token, trocado por uma sessão de edição mais longa), que o
 * Apps Script verifica e confere contra a lista de editores. Config (endpoint +
 * client ID do OAuth) guardada em localStorage. Exposto em window.Store.
 */
(function () {
  "use strict";

  const LS_ENDPOINT = "atribuicao.endpoint";
  const LS_CLIENTID = "atribuicao.clientId";

  const DISC_COLS = ["Ordem", "Curso", "Disciplina", "Horario", "CH", "Professor(a)"];
  const PROF_COLS = ["Ordem", "Docentes", "CargaCompleta"];

  function getConfig() {
    // localStorage (override do ⚙) tem prioridade; senão, o embutido (config.js).
    const baked = (typeof window !== "undefined" && window.APP_CONFIG) || {};
    return {
      endpoint: localStorage.getItem(LS_ENDPOINT) || baked.endpoint || "",
      clientId: localStorage.getItem(LS_CLIENTID) || baked.clientId || "",
    };
  }
  function setConfig(endpoint, clientId) {
    if (endpoint != null) localStorage.setItem(LS_ENDPOINT, endpoint.trim());
    if (clientId != null) localStorage.setItem(LS_CLIENTID, clientId.trim());
  }

  // ---- CSV ---------------------------------------------------------------
  // Parser simples com suporte a aspas e vírgulas dentro de campos.
  function parseCSV(text) {
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += c;
        }
      } else if (c === '"') {
        inQuotes = true;
      } else if (c === ",") {
        row.push(field);
        field = "";
      } else if (c === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += c;
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  }

  function csvToObjects(text) {
    const rows = parseCSV(text).filter((r) => r.length && r.some((c) => c !== ""));
    if (!rows.length) return [];
    const header = rows[0].map((h) => h.trim());
    return rows.slice(1).map((r) => {
      const obj = {};
      header.forEach((h, i) => (obj[h] = (r[i] !== undefined ? r[i] : "").trim()));
      return obj;
    });
  }

  function escapeCSV(v) {
    v = v == null ? "" : String(v);
    if (/[",\n]/.test(v)) return '"' + v.replace(/"/g, '""') + '"';
    return v;
  }

  function objectsToCSV(objs, cols) {
    const lines = [cols.join(",")];
    for (const o of objs) lines.push(cols.map((c) => escapeCSV(o[c])).join(","));
    return lines.join("\n");
  }

  // ---- Casamento tolerante de cabeçalhos ---------------------------------
  // Normaliza um nome de coluna: sem acento, minúsculo, só letras/números.
  //   "Professor(a)" → "professora" ; "Horário" → "horario" ; "C.H." → "ch"
  function normalizeKey(s) {
    return String(s == null ? "" : s)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  }

  // Um cabeçalho combina com um alias se for igual ao alias OU (para aliases
  // com 5+ chars) começar por ele — cobre "Docentes por ordem…", "Cursos" etc.
  // Aliases curtos (ch, id, n) exigem igualdade exata para não haver colisão.
  function headerMatches(normHeader, alias) {
    if (normHeader === alias) return true;
    return alias.length >= 5 && normHeader.startsWith(alias);
  }

  // Specs em ORDEM CANÔNICA (usada no fallback posicional). `label` é exibido
  // no painel de mapeamento. `optional` = só casa por cabeçalho, nunca por posição.
  const SPEC_DISC = [
    { key: "Ordem", label: "Ordem", aliases: ["ordem", "order", "numero", "num", "no", "n", "id", "item", "indice"] },
    { key: "Curso", label: "Curso", aliases: ["curso", "cursos", "course"] },
    { key: "Disciplina", label: "Disciplina", aliases: ["disciplina", "disciplinas", "materia", "componente", "componentecurricular", "discipline"] },
    { key: "Horario", label: "Horário", aliases: ["horario", "horarios", "horariocodigo", "codigohorario", "schedule"] },
    { key: "CH", label: "CH (carga horária)", aliases: ["ch", "cargahoraria", "cargahorariatotal", "chtotal", "carga"] },
    { key: "Professor(a)", label: "Professor(a)", aliases: ["professora", "professor", "professores", "professorresponsavel", "docenteresponsavel", "responsavel", "docente", "docentes", "prof"] },
  ];
  const SPEC_PROF = [
    { key: "Ordem", label: "Ordem", aliases: ["ordem", "order", "numero", "num", "no", "n", "id"] },
    { key: "Docentes", label: "Docente (nome)", aliases: ["docentes", "docente", "professor", "professora", "professores", "nome", "nomes", "professorresponsavel"] },
    { key: "CargaCompleta", label: "Carga completa", optional: true, aliases: ["cargacompleta", "indisponivel", "completa"] },
  ];
  const SPECS = { disc: SPEC_DISC, prof: SPEC_PROF };

  function headersOf(rawRows) {
    return rawRows && rawRows.length ? Object.keys(rawRows[0]) : [];
  }

  // Sugere qual coluna de origem alimenta cada campo canônico.
  // 1) casa por cabeçalho (tolerante); 2) fallback posicional (posição canônica
  // se livre). Retorna { campoKey: colunaOrigem | null }.
  function suggestMapping(kind, sourceKeys) {
    const specs = SPECS[kind];
    const normKeys = sourceKeys.map(normalizeKey);
    const used = new Set();
    const mapping = {};
    for (const spec of specs) {
      mapping[spec.key] = null;
      for (let i = 0; i < sourceKeys.length; i++) {
        if (used.has(i)) continue;
        if (spec.aliases.some((a) => headerMatches(normKeys[i], a))) {
          mapping[spec.key] = sourceKeys[i];
          used.add(i);
          break;
        }
      }
    }
    specs.forEach((spec, idx) => {
      if (mapping[spec.key] != null || spec.optional) return;
      if (sourceKeys[idx] != null && !used.has(idx)) {
        mapping[spec.key] = sourceKeys[idx];
        used.add(idx);
      }
    });
    return mapping;
  }

  // Reordena registros brutos no schema canônico usando um mapeamento explícito.
  function remapWithMapping(rawRows, kind, mapping) {
    const specs = SPECS[kind];
    return rawRows.map((r) => {
      const o = {};
      for (const spec of specs) {
        const src = mapping[spec.key];
        o[spec.key] = src != null && src !== "" ? r[src] : "";
      }
      return o;
    });
  }

  function toNum(v) {
    if (v === "" || v == null) return "";
    const n = Number(String(v).trim().replace(",", "."));
    return Number.isFinite(n) ? n : "";
  }

  // Caixa de seleção do Sheets chega como true/false; aceita também texto.
  function toBool(v) {
    if (v === true) return true;
    return /^(true|verdadeiro|sim|s|x|1|yes)$/i.test(String(v == null ? "" : v).trim());
  }

  function coerce(kind, rows) {
    if (kind === "disc") {
      return rows
        .map((d) => ({
          Ordem: toNum(d.Ordem),
          Curso: String(d.Curso || "").trim(),
          Disciplina: String(d.Disciplina || "").trim(),
          Horario: String(d.Horario || "").trim(),
          CH: toNum(d.CH),
          "Professor(a)": String(d["Professor(a)"] || "").trim(),
        }))
        .filter((d) => d.Ordem !== "" || d.Disciplina);
    }
    return rows
      .map((p) => ({
        Ordem: toNum(p.Ordem),
        Docentes: String(p.Docentes || "").trim(),
        CargaCompleta: toBool(p.CargaCompleta),
      }))
      .filter((p) => p.Docentes);
  }

  // Aplica um mapeamento (do painel) e devolve os registros já no schema final.
  function applyMapping(kind, rawRows, mapping) {
    return coerce(kind, remapWithMapping(rawRows, kind, mapping));
  }

  // Auto (usado na leitura da planilha): sugere e aplica em um passo.
  function normalizeDisciplinas(arr) {
    if (!arr || !arr.length) return [];
    return applyMapping("disc", arr, suggestMapping("disc", headersOf(arr)));
  }
  function normalizeProfessores(arr) {
    if (!arr || !arr.length) return [];
    return applyMapping("prof", arr, suggestMapping("prof", headersOf(arr)));
  }

  const fieldsOf = (kind) => SPECS[kind].map((s) => ({ key: s.key, label: s.label }));

  // ---- Leitura de .xlsx (SheetJS) ---------------------------------------
  // Lê um workbook e devolve { nomeAba: [registros] }, com a 1ª linha como
  // cabeçalho; descarta colunas sem título e linhas vazias.
  function readWorkbook(arrayBuffer) {
    const wb = XLSX.read(arrayBuffer, { type: "array" });
    const sheets = {};
    wb.SheetNames.forEach((name) => {
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: "", raw: false });
      const clean = rows
        .map((r) => {
          const o = {};
          Object.keys(r).forEach((k) => {
            if (!/^__EMPTY/.test(k) && String(k).trim() !== "") o[k] = r[k];
          });
          return o;
        })
        .filter((r) => Object.values(r).some((v) => String(v).trim() !== ""));
      if (clean.length) sheets[name] = clean;
    });
    return sheets;
  }

  // Quantos campos (fora "Ordem", ambíguo) casam por cabeçalho — usado para
  // adivinhar qual aba é de disciplinas e qual é de docentes.
  function countHeaderMatches(kind, headers) {
    const norm = headers.map(normalizeKey);
    let c = 0;
    for (const spec of SPECS[kind]) {
      if (spec.key === "Ordem") continue;
      if (norm.some((nk) => spec.aliases.some((a) => headerMatches(nk, a)))) c++;
    }
    return c;
  }

  // Detecta, num conjunto de abas, qual alimenta disciplinas e qual docentes.
  function detectSheets(sheets) {
    const names = Object.keys(sheets);
    const scoreD = {}, scoreP = {};
    names.forEach((n) => {
      const h = headersOf(sheets[n]);
      scoreD[n] = countHeaderMatches("disc", h);
      scoreP[n] = countHeaderMatches("prof", h);
    });
    let disc = null, best = -1;
    names.forEach((n) => { if (scoreD[n] > best) { best = scoreD[n]; disc = n; } });
    let prof = null; best = -1;
    names.forEach((n) => {
      if (n === disc && names.length > 1) return;
      if (scoreP[n] > best) { best = scoreP[n]; prof = n; }
    });
    return { disc, prof };
  }

  // ---- Rede (Apps Script) -----------------------------------------------
  async function fetchFromSheet() {
    const { endpoint } = getConfig();
    if (!endpoint) throw new Error("Endpoint do Apps Script não configurado.");
    const res = await fetch(endpoint, { method: "GET" });
    if (!res.ok) throw new Error("Falha ao carregar (HTTP " + res.status + ")");
    const data = await res.json();
    return {
      disciplinas: normalizeDisciplinas(data.disciplinas || []),
      professores: normalizeProfessores(data.professores || []),
    };
  }

  // POST em text/plain para evitar preflight CORS com o Apps Script.
  async function postJson(body) {
    const { endpoint } = getConfig();
    if (!endpoint) throw new Error("Endpoint do Apps Script não configurado.");
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error("Falha de rede (HTTP " + res.status + ")");
    return res.json();
  }

  // Erro vindo do Apps Script. `auth` marca login/sessão inválidos ou
  // expirados: resolve-se entrando de novo (o Code.gs antigo não manda
  // authError, daí o teste pela mensagem).
  function erroDoServidor(data, padrao) {
    const e = new Error(data.error || padrao);
    e.auth = !!data.authError || /login inválido|expirad|sem login|sessão/i.test(data.error || "");
    return e;
  }

  // Login: troca o ID token do Google (vale 1 h) pela identidade, a permissão,
  // o professor ligado ao e-mail e, para editores e professores, uma sessão
  // mais longa. Retorna { email, canWrite, professor, session, sessionExp } —
  // professor e session vazios num Code.gs antigo.
  async function whoami(idToken) {
    const data = await postJson({ idToken });
    if (!data.ok) throw erroDoServidor(data, "Falha na autenticação.");
    return {
      email: data.email || "",
      canWrite: !!data.canWrite,
      professor: data.professor || "",
      session: data.session || "",
      sessionExp: Number(data.sessionExp) || 0,
    };
  }

  // Confere uma sessão guardada (ao reabrir o app). Retorna { email, canWrite, professor }.
  async function whoamiSession(session) {
    const data = await postJson({ session });
    if (!data.ok) throw erroDoServidor(data, "Falha na autenticação.");
    return { email: data.email || "", canWrite: !!data.canWrite, professor: data.professor || "" };
  }

  // Grava as atribuições [{ordem, professor}] e a carga completa dos
  // professores [{docente, cargaCompleta}]. `cred` = { session } ou { idToken }.
  async function save({ assignments, professores }, cred) {
    if (!cred || !(cred.session || cred.idToken)) {
      const e = new Error("faça login com o Google para salvar");
      e.auth = true;
      throw e;
    }
    const data = await postJson(Object.assign({}, cred, { assignments, professores }));
    if (!data.ok) throw erroDoServidor(data, "Erro ao salvar.");
    // Um Code.gs anterior a esta função ignora `professores` sem dar erro.
    if (professores && professores.length && typeof data.profsUpdated !== "number") {
      throw new Error("o Apps Script publicado não grava a carga completa: publique a nova versão do Code.gs");
    }
    return data;
  }

  window.Store = {
    DISC_COLS,
    PROF_COLS,
    getConfig,
    setConfig,
    parseCSV,
    csvToObjects,
    objectsToCSV,
    normalizeDisciplinas,
    normalizeProfessores,
    headersOf,
    fieldsOf,
    suggestMapping,
    applyMapping,
    readWorkbook,
    detectSheets,
    fetchFromSheet,
    whoami,
    whoamiSession,
    save,
  };
})();
