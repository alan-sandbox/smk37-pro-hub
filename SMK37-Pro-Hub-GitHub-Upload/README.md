# Hub Pessoal · M-VAVE SMK-37 Pro

Interface Web MIDI em Português para alternar entre **26 firmwares verificados exclusivamente para o M-VAVE SMK-37 Pro** direto pelo Chrome ou Edge (~35 segundos por troca).

**Abrir o Hub online:** https://alan-sandbox.github.io/smk37-pro-hub/

## Recursos de segurança
- **Bloqueio de modelo:** recusa automaticamente qualquer `.fwsc` de `FM-1`, `SMK-37 Elite` ou `MKE-P37`.
- **Integridade completa:** valida `SHA-256`, blocos de interleave (20 ou 36), `CRC-16` do cabeçalho UFW, `flash.bin` e `ota.bin` antes de enviar 1 byte.
- **Adaptação Stage-1 automática:** compatível com transições entre todos os 26 firmwares (incluindo `JAZZY OS`, `ChoralRoot`, `fm1-dock` e retorno ao `M-VAVE Original v016`).
- **Retorno de fábrica:** o firmware oficial `M-VAVE Original v016` não é hospedado neste repositório; ele é baixado diretamente da origem preservada pela comunidade com verificação obrigatória de `SHA-256` antes da gravação.

## Créditos e Licenças
Consulte [LICENSES/CREDITS.md](LICENSES/CREDITS.md) e [LICENSES/GPL-3.0.txt](LICENSES/GPL-3.0.txt) para todos os autores originais, repositórios e licenças.
