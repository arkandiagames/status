# Status da Arkandia Games

Verificação externa dos serviços públicos da Arkandia, a cada 5 minutos, rodando **fora** da infraestrutura
monitorada (GitHub Actions). Decisão: ADR-0014 no repositório `arkandiagames/arkandiacore`.

Página: <https://arkandiagames.github.io/status/>

## Como funciona

| Peça | O que faz |
|---|---|
| [`services.json`](services.json) | Lista do que é verificado: endereço público, códigos HTTP aceitos e, opcionalmente, um trecho que a resposta precisa conter |
| [`scripts/check.mjs`](scripts/check.mjs) | Testa cada serviço (com uma nova tentativa depois de 10 s), grava `data/status.json` e trata as transições |
| [`.github/workflows/check.yml`](.github/workflows/check.yml) | Roda a verificação a cada 5 min e grava o histórico no repositório |
| [`site/`](site/index.html) | Página estática; lê `data/status.json` direto do repositório, então não precisa publicar a cada verificação |
| [`.github/workflows/pages.yml`](.github/workflows/pages.yml) | Publica a página quando `site/` muda |

Quando um serviço cai, a verificação abre um issue com o rótulo **incidente** (o GitHub avisa por e-mail quem acompanha
o repositório) e, se existir o segredo `DISCORD_WEBHOOK_URL` em *Settings → Secrets and variables → Actions*, avisa no
Discord. Quando o serviço volta, comenta a duração e fecha o issue.

Redirecionamentos não são seguidos: um `307` para a tela de login já prova que a Central respondeu.

## Regras deste repositório (é público)

- Só endereços públicos e o histórico de disponibilidade. Nada de token, IP interno, porta, staging ou painel interno.
- O webhook do Discord fica só nos segredos do repositório, nunca em arquivo.
- Mudança em `services.json` passa pelo teste (`node --test "scripts/*.test.mjs"`).

## Limites conhecidos

- O GitHub pode atrasar execuções agendadas em horários de pico (minutos, não horas).
- Repositórios públicos sem atividade por 60 dias têm os agendamentos desligados; os commits de histórico mantêm o
  repositório ativo.
- Endereço próprio (`status.arkandia.com.br`) exige um registro DNS no Cloudflare: mudança de DNS de produção, só com
  aprovação.

## Rodar localmente

```bash
node --test "scripts/*.test.mjs"     # testes, sem rede externa
node scripts/check.mjs               # verificação real; sem GITHUB_TOKEN não abre issues
```
