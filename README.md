# Despesas Pessoais (Fluxo)

Sistema de controle de despesas pessoais responsivo para **celular e computador**, com todos os parcelamentos unificados em um só lugar, anexos/captura de comprovantes pela câmera e menu completo de configurações.

> **Status atual (Protótipo):** Todos os dados operam em uma camada REST simulada em memória (`TestBackend`) para teste imediato — nenhum banco de dados externo, `localStorage`, `sessionStorage` ou `indexedDB` é utilizado. Ao recarregar a página, os dados iniciais de demonstração são restaurados (ou você pode exportar/importar backups em **JSON** dentro de **Configurações → Dados e protótipo**).

## Principais funcionalidades

- **Layout responsivo (celular e computador)** com tema **Claro**, **Escuro** e **Automático**
- **2 abas principais:**
  - **Início:** resumo do mês, projeção de 6 meses (à vista vs parcelados), gastos por categoria e próximos vencimentos
  - **Extrato unificado:** despesas à vista, receitas e todos os parcelados (cartão de crédito, consórcios, empréstimos e financiamentos) com busca, filtros, ordenação e projeção expansível
- **Botão `+` (adicionar lançamento):** dropdown unificado com todas as opções (`Despesa avulsa`, `Cartão de crédito (parcelado)`, `Consórcio`, `Empréstimo`, `Financiamento / Carnê / Outro parcelado`, `Receita / Entrada`), data e horário exatos
- **Parcelas já pagas anteriormente:** cadastre contratos em andamento (ex.: financiamento 36x com 25/36 já pagas) e gerencie o histórico por slider ou marcação individual
- **Anexos e câmera:** envie arquivos/imagens ou tire foto direto pela câmera do dispositivo (com simulação de cupom para testes)
- **Configurações completas (7 módulos ativos):**
  1. **Gerenciar cartões de crédito** (criar, editar, remover com proteção para cartões em uso, limite, fechamento e vencimento)
  2. **Categorias personalizadas** (criar, renomear, escolher cor e remover — categorias padrão protegidas)
  3. **Mês e moeda** (dia de início do ciclo financeiro e exibir/ocultar centavos)
  4. **Lembretes e vencimentos** (alertas visuais de atraso/vencimento próximo e dias de antecedência)
  5. **Privacidade** (modo discreto `R$ ••••`)
  6. **Aparência** (Automático / Claro / Escuro)
  7. **Dados e protótipo** (exportar JSON, importar JSON, exportar CSV, log da API em teste e restaurar dados iniciais)

## Como executar

### Abrir localmente
Basta abrir o arquivo [`index.html`](./index.html) em qualquer navegador moderno (não requer build nem instalação de dependências).

### Publicar via GitHub Pages (opcional)
Nas configurações do repositório no GitHub, acesse **Settings → Pages**, selecione a branch **`main`** e a pasta **`/ (root)`**, e salve.
