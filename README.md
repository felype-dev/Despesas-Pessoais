# Despesas Pessoais

Aplicativo de controle de despesas pessoais e familiares para **celular (Android e iPhone)** e **computador**, 100% gratuito, sem cartão de crédito e sincronizado na nuvem via **Supabase**.

## Como colocar no ar (3 passos rápidos, ~5 minutos)

### 1. Criar seu banco gratuito no Supabase
1. Acesse [supabase.com](https://supabase.com), crie uma conta gratuita (**não pede cartão**) e clique em **New project**.
2. No menu lateral, abra **SQL Editor** → **New query**.
3. Copie **todo** o conteúdo do arquivo [`supabase/schema.sql`](./supabase/schema.sql), cole lá e clique em **Run**.
   *(Esse único script cria as tabelas, o cofre privado de fotos, os convites da família e todas as travas de segurança.)*
4. *(Recomendado para 2 pessoas entrarem direto)* Em **Authentication → Sign In / Providers → Email**, você pode desativar **Confirm email** se quiser entrar na hora sem esperar e-mail de confirmação.

### 2. Conectar o link do site no GitHub
1. No painel do Supabase, vá em **Project Settings → API** e copie:
   - **Project URL** (algo como `https://xxxx.supabase.co`)
   - **anon / publishable key** (chave pública do navegador)
2. Neste repositório do GitHub, vá em **Settings → Secrets and variables → Actions → aba Variables** e adicione duas variáveis:
   - `VITE_SUPABASE_URL` → sua **Project URL**
   - `VITE_SUPABASE_ANON_KEY` → sua chave pública **anon / publishable**
3. Em **Settings → Pages**, escolha **Source: GitHub Actions**.
4. Na aba **Actions**, clique em **Deploy PWA no GitHub Pages → Run workflow** (ou faça um novo commit).

> Seu app ficará disponível em: `https://felypemhs-sys.github.io/Despesas-Pessoais/`

*(Se preferir testar antes de salvar as variáveis no GitHub, basta abrir o link e colar a URL e a chave pública direto na tela inicial do app.)*

### 3. Instalar no celular (Android e iPhone)
- **Android (Chrome):** abra o link → menu `⋮` → **Adicionar à tela inicial** (ou **Instalar aplicativo**).
- **iPhone (Safari):** abra o link → botão **Compartilhar** → **Adicionar à Tela de Início**.

## Como usar com outra pessoa (família)
1. **Você (1º acesso):** crie sua conta (nome, e-mail e senha). O app cria o espaço **Nossa Casa** zerado com as 11 categorias padrão.
2. **Gerar convite:** toque no ícone de **Configurações** (canto superior direito) → **Família e convites** → **Gerar código de convite** → **Copiar link WhatsApp**.
3. **Outra pessoa:** abre o link recebido, instala o app na tela inicial, cria a própria conta e entra automaticamente no mesmo espaço compartilhado.
4. **Segurança:** mesmo com o código deste repositório público, **ninguém de fora consegue criar outra família nem ver seus dados ou comprovantes** (tudo é bloqueado por login, convite e regras internas no banco).

## O que está incluso
- **Início:** resumo do mês, projeção de 6 meses (à vista vs parcelados), gastos por categoria e próximos vencimentos com alertas visuais (`Vence hoje`, `Vence em Xd`, `Atrasado`).
- **Extrato unificado:** despesas à vista, receitas e todos os parcelamentos (cartão de crédito, consórcios, empréstimos e financiamentos) com busca, filtros, ordenação e mostra **quem lançou** cada gasto.
- **Parcelas já pagas anteriormente:** cadastre financiamentos em andamento (ex.: 36x com 25 já pagas) e ajuste o histórico por slider ou parcela por parcela.
- **Fotos e comprovantes privados:** compressão automática no celular (~200 KB), limite de 5 MB para arquivos/PDFs e limpeza automática do armazenamento ao excluir uma despesa.
- **Configurações completas:** Família e convites, Cartões de crédito, Categorias personalizadas, Dia do mês financeiro e centavos, Lembretes visuais, Privacidade (`R$ ••••`) + **PIN opcional de 4 dígitos** no aparelho, Aparência (Claro/Escuro/Auto) e Backup (exportar/importar JSON e exportar CSV).
- **Funciona mesmo se a internet oscilar:** mantém os últimos dados salvos para leitura offline no aparelho e atualiza assim que o sinal voltar.

## Desenvolvimento local
```bash
npm install
cp .env.example .env
# preencha VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY
npm run dev
```
