/**
 * Code.gs — Web App de persistência para o artefato de atribuição.
 *
 * doGet  → { disciplinas: [...], professores: [...] }  (leitura pública; se
 *          a aba Professores tiver colunas de e-mail, elas não saem daqui)
 * doPost → autentica pelo ID token do Google (login) ou por uma sessão emitida
 *          por este script, e:
 *          • { idToken } → { ok, email, canWrite, professor, session, sessionExp }
 *            (login). professor = nome do docente cujo e-mail é o do login,
 *            segundo a planilha privada EMAILS_SPREADSHEET_ID, ou "". O ID
 *            token do Google vale só 1 h; para editores e professores o login
 *            devolve uma sessão própria, assinada aqui, que vale SESSION_HOURS.
 *          • { session } → { ok, email, canWrite, professor }  (confere a sessão guardada)
 *          • { session | idToken, assignments: [...], professores: [...] }
 *                                           → grava se o e-mail for editor
 *            assignments: [{ ordem, professor }] → aba Disciplinas
 *            professores: [{ docente, cargaCompleta }] → aba Professores,
 *            coluna "Carga completa" (criada com caixas de seleção se faltar)
 *
 * Só e-mails em ALLOWED_EMAILS podem gravar; os demais ficam em leitura
 * (professores reconhecidos só veem o próprio painel no app).
 * Falha de login/sessão volta com authError: true (o app pede novo login).
 * Para derrubar todas as sessões: apague a propriedade SESSION_SECRET em
 * Configurações do projeto › Propriedades do script.
 * Configure SPREADSHEET_ID, EMAILS_SPREADSHEET_ID, OAUTH_CLIENT_ID e
 * ALLOWED_EMAILS abaixo.
 * Deploy: Implantar › Nova implantação › App da Web › Executar como: você ›
 *         Quem tem acesso: Qualquer pessoa. Copie a URL /exec para o app (⚙).
 */

// ==== Configuração ====
var SPREADSHEET_ID = "1x-H5cIxhGhh-0fs2JGZ-AUifTzWKldbWiImEze8OjTM";
// Relação docente–e-mail, numa planilha à parte e privada (só o dono a abre),
// para os e-mails não ficarem na planilha da distribuição. Aba "Emails" com as
// colunas Docente e Email; aceita mais de um e-mail por célula, separados por
// vírgula. "" desliga o reconhecimento de professores.
var EMAILS_SPREADSHEET_ID = "1posG6BgDXEPZ0t-VufDYs5b7SOcClnRtOLdVEGbYOhY";
var SHEET_EMAILS = "Emails";
// Client ID do OAuth (Web application) criado no Google Cloud — o mesmo usado no
// site. Serve para conferir que o ID token foi emitido para este app.
var OAUTH_CLIENT_ID = "23226739408-vs77ncdednf9vh3ijjemf9s6vfc1ub1c.apps.googleusercontent.com";
// E-mails que podem gravar (minúsculo). Os demais ficam em somente leitura.
var ALLOWED_EMAILS = ["moiseis@gmail.com"];
var SHEET_DISCIPLINAS = "Disciplinas";
var SHEET_PROFESSORES = "Professores";
// Coluna da aba Professores que marca quem declarou a carga horária completa.
var COL_CARGA_COMPLETA = "Carga completa";
// Quanto tempo o editor fica logado depois de entrar com o Google.
var SESSION_HOURS = 12;

function _ss() {
  return SpreadsheetApp.openById(SPREADSHEET_ID);
}

function _sheetToObjects(sheet) {
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return { header: values[0] || [], rows: [] };
  var header = values[0].map(function (h) { return String(h).trim(); });
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    if (r.every(function (c) { return c === "" || c === null; })) continue;
    var obj = {};
    for (var j = 0; j < header.length; j++) obj[header[j]] = r[j];
    rows.push(obj);
  }
  return { header: header, rows: rows };
}

function _json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

// Normaliza um nome de coluna: sem acento, minúsculo, só letras/números.
function _normKey(s) {
  return String(s == null ? "" : s)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

// Localiza a coluna cujo cabeçalho casa (igual, ou começa por alias de 5+ chars)
// com algum dos aliases. Retorna o índice ou -1.
function _findCol(header, aliases) {
  var norm = header.map(_normKey);
  for (var i = 0; i < norm.length; i++) {
    for (var j = 0; j < aliases.length; j++) {
      var a = aliases[j];
      if (norm[i] === a || (a.length >= 5 && norm[i].indexOf(a) === 0)) return i;
    }
  }
  return -1;
}

// A leitura é pública: não expõe os e-mails dos professores (qualquer coluna
// cujo cabeçalho comece por "email"/"e-mail").
function _semEmail(row) {
  var out = {};
  for (var k in row) if (_normKey(k).indexOf("email") !== 0) out[k] = row[k];
  return out;
}

function doGet() {
  try {
    var ss = _ss();
    var dis = _sheetToObjects(ss.getSheetByName(SHEET_DISCIPLINAS));
    var prof = _sheetToObjects(ss.getSheetByName(SHEET_PROFESSORES));
    return _json({ ok: true, disciplinas: dis.rows, professores: prof.rows.map(_semEmail) });
  } catch (err) {
    return _json({ ok: false, error: String(err) });
  }
}

// Verifica o ID token do Google via endpoint oficial tokeninfo. Retorna
// { ok, email, error } — ok apenas se assinatura/validade/audiência conferem.
function _verifyIdToken(idToken) {
  if (!idToken) return { ok: false, error: "Sem login." };
  try {
    var resp = UrlFetchApp.fetch(
      "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken),
      { muteHttpExceptions: true }
    );
    if (resp.getResponseCode() !== 200) {
      return { ok: false, error: "Login inválido ou expirado." };
    }
    var info = JSON.parse(resp.getContentText());
    if (info.aud !== OAUTH_CLIENT_ID) {
      return { ok: false, error: "Token emitido para outro aplicativo." };
    }
    if (String(info.email_verified) !== "true") {
      return { ok: false, error: "E-mail não verificado." };
    }
    return { ok: true, email: String(info.email || "").toLowerCase() };
  } catch (err) {
    return { ok: false, error: "Falha ao verificar login: " + err };
  }
}

// ---- Sessão de edição -----------------------------------------------------
// Token "dados.assinatura": dados = { email, exp } em base64; assinatura =
// HMAC-SHA256 com um segredo gerado na 1ª vez e guardado nas propriedades do
// script (nunca sai do servidor).
function _sessionSecret() {
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty("SESSION_SECRET");
  if (!secret) {
    secret = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty("SESSION_SECRET", secret);
  }
  return secret;
}

function _sign(data) {
  return Utilities.base64EncodeWebSafe(
    Utilities.computeHmacSha256Signature(data, _sessionSecret(), Utilities.Charset.UTF_8)
  );
}

function _issueSession(email) {
  var exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  var data = Utilities.base64EncodeWebSafe(
    JSON.stringify({ email: email, exp: exp }), Utilities.Charset.UTF_8
  );
  return { token: data + "." + _sign(data), exp: exp };
}

// Retorna { ok, email, error } — ok só se a assinatura confere e não expirou.
function _verifySession(token) {
  var parts = String(token || "").split(".");
  if (parts.length !== 2 || _sign(parts[0]) !== parts[1]) {
    return { ok: false, error: "Sessão inválida. Faça login de novo." };
  }
  var info;
  try {
    info = JSON.parse(
      Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString("UTF-8")
    );
  } catch (err) {
    return { ok: false, error: "Sessão inválida. Faça login de novo." };
  }
  if (!(Number(info.exp) > Date.now())) {
    return { ok: false, error: "Sessão expirada. Faça login de novo." };
  }
  return { ok: true, email: String(info.email || "").toLowerCase() };
}

function _isEditor(email) {
  for (var i = 0; i < ALLOWED_EMAILS.length; i++) {
    if (String(ALLOWED_EMAILS[i]).toLowerCase() === email) return true;
  }
  return false;
}

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents || "{}");
    var auth = body.session ? _verifySession(body.session) : _verifyIdToken(body.idToken);
    if (!auth.ok) return _json({ ok: false, authError: true, error: auth.error });
    var canWrite = _isEditor(auth.email);

    // whoami: sem nada a gravar, só devolve identidade/permissão. Num login
    // com o Google, editores e professores reconhecidos recebem a sessão longa
    // (para professores ela só identifica: gravar exige estar em ALLOWED_EMAILS).
    if (!body.assignments && !body.professores) {
      var professor = _professorDoEmail(auth.email);
      var out = { ok: true, email: auth.email, canWrite: canWrite, professor: professor };
      if ((canWrite || professor) && !body.session) {
        var s = _issueSession(auth.email);
        out.session = s.token;
        out.sessionExp = s.exp;
      }
      return _json(out);
    }
    if (!canWrite) {
      return _json({ ok: false, email: auth.email, canWrite: false, error: "Sem permissão de escrita." });
    }

    var ss = _ss();
    var updated = _saveAssignments(ss, body.assignments || []);
    var profsUpdated = _saveProfessores(ss, body.professores || []);
    return _json({
      ok: true, email: auth.email, canWrite: true,
      updated: updated, profsUpdated: profsUpdated
    });
  } catch (err) {
    return _json({ ok: false, error: String(err) });
  }
}

// Grava o professor de cada disciplina (por Ordem). Retorna quantas gravou.
function _saveAssignments(ss, assignments) {
  if (!assignments.length) return 0;
  var sheet = ss.getSheetByName(SHEET_DISCIPLINAS);
  var values = sheet.getDataRange().getValues();
  var header = values[0].map(function (h) { return String(h).trim(); });

  // Resolução tolerante (maiúsc./acentos/pontuação); fallback posicional:
  // Ordem = 1ª coluna, Professor = última coluna (layout canônico).
  var colOrdem = _findCol(header, ["ordem", "order", "numero", "num", "id"]);
  if (colOrdem < 0) colOrdem = 0;
  var colProf = _findCol(header, [
    "professora", "professor", "professores", "professorresponsavel",
    "docenteresponsavel", "responsavel", "docente"
  ]);
  if (colProf < 0) colProf = header.length - 1;

  // Índice Ordem → número da linha (1-based na planilha).
  var ordemToRow = {};
  for (var i = 1; i < values.length; i++) {
    var o = values[i][colOrdem];
    if (o !== "" && o !== null) ordemToRow[Number(o)] = i + 1;
  }

  var updated = 0;
  for (var k = 0; k < assignments.length; k++) {
    var a = assignments[k];
    var row = ordemToRow[Number(a.ordem)];
    if (row) {
      sheet.getRange(row, colProf + 1).setValue(a.professor || "");
      updated++;
    }
  }
  return updated;
}

// Coluna com o nome do docente na aba Professores (fallback: 2ª coluna).
function _colNomeProf(header) {
  var col = _findCol(header, [
    "docentes", "docente", "professor", "professora", "professores", "nome", "nomes"
  ]);
  return col >= 0 ? col : header.length > 1 ? 1 : 0;
}

// Nome do docente cujo e-mail é o do login, segundo a planilha privada de
// e-mails (aceita mais de um por célula, separados por vírgula, ponto e vírgula
// ou espaço). O nome volta como está na aba Professores (comparado sem acento
// nem maiúsculas), para o app achar o docente. "" se ninguém casar.
function _professorDoEmail(email) {
  email = String(email || "").trim().toLowerCase();
  if (!email || !EMAILS_SPREADSHEET_ID) return "";
  var values;
  try {
    var book = SpreadsheetApp.openById(EMAILS_SPREADSHEET_ID);
    var sheet = book.getSheetByName(SHEET_EMAILS) || book.getSheets()[0];
    values = sheet ? sheet.getDataRange().getValues() : [];
  } catch (err) {
    // Planilha de e-mails apagada ou sem acesso: o login segue, sem professores.
    console.error("Planilha de e-mails: " + err);
    return "";
  }
  if (values.length < 2) return "";
  var header = values[0].map(function (h) { return String(h).trim(); });
  var colEmail = _findCol(header, ["email"]);
  if (colEmail < 0) return "";
  var colNome = _colNomeProf(header);
  var nome = "";
  for (var i = 1; i < values.length && !nome; i++) {
    var lista = String(values[i][colEmail]).toLowerCase().split(/[\s,;]+/);
    if (lista.indexOf(email) >= 0) nome = String(values[i][colNome]).trim();
  }
  if (!nome) return "";

  var prof = _ss().getSheetByName(SHEET_PROFESSORES).getDataRange().getValues();
  var colProf = _colNomeProf(prof[0].map(function (h) { return String(h).trim(); }));
  for (var j = 1; j < prof.length; j++) {
    var p = String(prof[j][colProf]).trim();
    if (_normKey(p) === _normKey(nome)) return p;
  }
  return nome; // fora da lista do semestre: o app avisa
}

// Grava a "carga completa" de cada docente (por nome) na aba Professores.
// Se a coluna não existir, cria no fim, com caixas de seleção. Retorna quantas gravou.
function _saveProfessores(ss, profs) {
  if (!profs.length) return 0;
  var sheet = ss.getSheetByName(SHEET_PROFESSORES);
  var values = sheet.getDataRange().getValues();
  var header = values[0].map(function (h) { return String(h).trim(); });

  var colNome = _colNomeProf(header);

  var colFlag = _findCol(header, ["cargacompleta", "indisponivel", "completa"]);
  if (colFlag < 0) {
    colFlag = header.length;
    var faltam = colFlag + 1 - sheet.getMaxColumns();
    if (faltam > 0) sheet.insertColumnsAfter(sheet.getMaxColumns(), faltam);
    sheet.getRange(1, colFlag + 1).setValue(COL_CARGA_COMPLETA);
    if (values.length > 1) sheet.getRange(2, colFlag + 1, values.length - 1, 1).insertCheckboxes();
  }

  var nomeToRow = {};
  for (var i = 1; i < values.length; i++) {
    var n = String(values[i][colNome]).trim();
    if (n) nomeToRow[n] = i + 1;
  }

  var updated = 0;
  for (var k = 0; k < profs.length; k++) {
    var row = nomeToRow[String(profs[k].docente || "").trim()];
    if (row) {
      sheet.getRange(row, colFlag + 1).setValue(!!profs[k].cargaCompleta);
      updated++;
    }
  }
  return updated;
}
