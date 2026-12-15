# Persistência via Google Apps Script (com login Google)

O artefato lê e grava os dados numa **planilha do Google** através de um **Web App do
Apps Script**. Não há servidor próprio para manter: o script roda como você (dono da
planilha), a **leitura é pública** (acompanhamento) e a **escrita exige login Google** —
só e-mails autorizados (ex.: `moiseis@gmail.com`) conseguem gravar; os demais ficam em
modo somente leitura. O login é **verificado no servidor** (o Apps Script confere o ID
token no endpoint oficial do Google), então não dá para burlar pelo navegador.

## 1. Criar a planilha

Crie uma planilha no Google Drive com **duas abas**:

- **`Disciplinas`** — cabeçalho: `Ordem, Curso, Disciplina, Horario, CH, Professor(a)`
- **`Professores`** — cabeçalho: `Ordem, Docentes` (e, opcional, `Carga completa`)

Semeie a partir dos CSVs do projeto (`data/disciplinas_2026_2.csv` e
`data/professores_2026_2.csv`), via **Arquivo › Importar › Enviar**. A coluna
`Professor(a)` pode ficar vazia — é ela que o app preenche ao atribuir.

A coluna `Carga completa` (caixas de seleção) marca o professor que declarou a carga
horária completa: no app ele fica indisponível para novas atribuições. Não precisa
criá-la: o script a cria no fim da aba `Professores` na primeira vez que alguém marca
um professor no app.

### Planilha de e-mails dos docentes (opcional, privada)

Os e-mails ficam **fora** da planilha da distribuição, numa planilha à parte que só o
dono abre (`EMAILS_SPREADSHEET_ID` no `Code.gs`), com uma aba **`Emails`** e as colunas
`Docente` e `Email`. Quem entra no site com um desses e-mails vê a aba **Meu painel**, só
de leitura: a grade dele, as disciplinas atribuídas e as livres, cada uma dizendo se choca
com o horário dele. Aceita mais de um e-mail por célula (separe com vírgula), sem
diferenciar maiúsculas. O nome é comparado com a aba `Professores` sem acento nem
maiúsculas, então a lista vale de um semestre para outro. Se essa planilha sumir ou
ficar inacessível, o login continua funcionando, só que sem reconhecer professores.

## 2. Criar o Client ID do Google (OAuth) — para o login

1. Acesse <https://console.cloud.google.com/> e crie/escolha um projeto.
2. **APIs e serviços › Tela de consentimento OAuth** (hoje "Google Auth Platform"):
   configure (tipo "Externo") e, em **Branding**, preencha nome, e-mail, página inicial
   e o link da política de privacidade (`…/privacidade.html` do site). Depois, em
   **Público-alvo**, clique em **Publicar app**: em "Testando", só os usuários de teste
   entram. Com login básico (nome e e-mail) e sem logotipo, não há verificação.
3. **APIs e serviços › Credenciais › Criar credenciais › ID do cliente OAuth**:
   - Tipo: **Aplicativo da Web**.
   - **Origens JavaScript autorizadas:** as URLs onde o site roda, por exemplo
     `https://SEU-USUARIO.github.io` e, para testes, `http://localhost:8099`.
4. Copie o **Client ID** (`…apps.googleusercontent.com`). Ele é público (vai no site).

## 3. Instalar o script

1. Na planilha: **Extensões › Apps Script**.
2. Cole o conteúdo de [`Code.gs`](./Code.gs).
3. Preencha no topo:
   - `SPREADSHEET_ID` — ID da planilha (parte da URL entre `/d/` e `/edit`).
   - `OAUTH_CLIENT_ID` — o Client ID do passo 2 (o **mesmo** usado no site).
   - `ALLOWED_EMAILS` — lista de quem pode gravar, ex.: `["moiseis@gmail.com"]`.
4. Salve.

## 4. Implantar como Web App

1. **Implantar › Nova implantação** › Tipo: **App da Web**.
2. **Executar como:** eu (dono da planilha).
3. **Quem tem acesso:** Qualquer pessoa.
4. Implantar e autorizar (o Google pedirá permissão para editar a planilha).
5. Copie a **URL do app da Web** (termina em `/exec`).

## 5. Conectar o artefato

No site (**⚙ Configurar**):

- **Endpoint do Apps Script:** a URL `/exec`.
- **Client ID do Google:** o mesmo `OAUTH_CLIENT_ID`.

Salve e clique em **↻** para carregar. Quem for editar clica em **Entrar com Google**;
se o e-mail estiver na lista, o botão **Salvar** aparece. Sem login (ou fora da lista), o
app fica em somente leitura.

## Contrato da API

- `GET  /exec` → `{ ok, disciplinas: [...], professores: [...] }` (público).
- `POST /exec` (corpo `text/plain` com JSON), autenticado pelo `idToken` do Google
  ou por uma `session` emitida pelo script:
  - `{ idToken }` → `{ ok, email, canWrite, professor, session, sessionExp }` (login —
    *whoami*). `professor` é o docente cujo e-mail, na planilha de e-mails, é o do login (ou vazio). O ID token do
    Google vale só 1 hora; por isso, para editores e professores, o login devolve uma
    **sessão** assinada pelo script, que vale `SESSION_HOURS` (12 h). O site a guarda no
    navegador, então recarregar a página não desloga. A sessão de um professor só o
    identifica: gravar continua exigindo estar em `ALLOWED_EMAILS`.
  - `{ session }` → `{ ok, email, canWrite, professor }` (confere a sessão guardada ao
    reabrir o site).
  - `{ session | idToken, assignments: [{ ordem, professor }], professores: [{ docente, cargaCompleta }] }`
    → grava se `canWrite` (os dois campos são opcionais); retorna
    `{ ok, updated, profsUpdated }`. Login/sessão inválidos ou vencidos →
    `{ ok:false, authError:true, error }` (o site pede novo login e grava o que estava
    pendente em seguida); sem permissão → `{ ok:false, error }`.

## Segurança

A escrita exige um **ID token do Google válido**, verificado no servidor (assinatura,
validade e audiência conferidas via `oauth2.googleapis.com/tokeninfo`), e o e-mail precisa
estar em `ALLOWED_EMAILS`. Não há segredo compartilhado no navegador. O Client ID é
público por natureza (não é segredo). A leitura permanece aberta para o acompanhamento.

Para **adicionar/remover editores**, edite `ALLOWED_EMAILS` no `Code.gs` e reimplante.
A lista é conferida a cada gravação, então remover um e-mail vale na hora, mesmo para
quem tem sessão aberta.

A sessão de edição é assinada com um segredo que o script gera sozinho na primeira vez
e guarda em **Configurações do projeto › Propriedades do script** (`SESSION_SECRET`).
Para **derrubar todas as sessões** (ex.: um computador compartilhado ficou logado),
apague essa propriedade: todos precisarão entrar com o Google de novo. Para mudar a
duração, altere `SESSION_HOURS` no `Code.gs` e reimplante.

## Reimplantar após editar o `Code.gs`

**Implantar › Gerenciar implantações › (editar) › Nova versão** publica as mudanças na
mesma URL.
