# PROJECT.md --- Rede social textual distribuída

> Documento de visão, requisitos e arquitetura inicial para orientar
> agentes de programação (por exemplo, Codex) e colaboradores humanos.
>
> **Estado:** especificação inicial aprovada para iniciar uma
> implementação experimental. **Idioma do projeto/documentação
> inicial:** português. **Princípio central:** uma rede social textual
> aberta, distribuída e tolerante a falhas, sem autoridade central sobre
> conteúdo, identidade ou moderação.

## 1. Visão geral

Construir uma rede social de texto na qual cada instalação do aplicativo
no navegador constitui um **nó independente**. Os nós publicam, recebem,
armazenam seletivamente e retransmitem postagens por meio de conexões
P2P WebRTC.

A rede pode usar servidores voluntários de bootstrap e sinalização para
facilitar a descoberta e a negociação de conexões, mas não deve depender
de um servidor, operador, empresa ou organização específica para
continuar funcionando.

O projeto deve ser código aberto. Qualquer pessoa poderá executar um
servidor compatível de bootstrap/sinalização e participar da
infraestrutura da rede.

O objetivo da primeira versão é validar o funcionamento de uma rede
pequena, com poucos nós e postagens curtas. Não implementar de início
uma DHT completa, um protocolo BitTorrent ou mecanismos sofisticados de
consenso.

## 2. Princípios fundamentais

1.  **Identidade por nó:** a identidade pertence à instalação do
    aplicativo, não à pessoa física que a opera.
2.  **Pseudonimato:** o usuário não precisa informar nome, e-mail,
    telefone ou qualquer identidade civil.
3.  **Nós independentes:** duas abas, navegadores ou dispositivos podem
    representar identidades distintas, mesmo operados pela mesma pessoa.
4.  **Descentralização:** servidores bootstrap/sinalização ajudam a
    encontrar e conectar nós, mas não são donos da rede.
5.  **Tolerância a falhas e partições:** nós e servidores podem
    desaparecer temporariamente; a rede deve se recuperar por meio de
    informações replicadas.
6.  **Replicação seletiva:** cada nó mantém apenas uma parte do conteúdo
    recebido.
7.  **Autonomia local:** cada proprietário configura interesses,
    filtros, moderação, armazenamento e conexões do próprio nó.
8.  **Consistência eventual:** contagens de curtidas, flags e respostas
    são aproximadas e podem divergir temporariamente entre nós.
9.  **Código e protocolo abertos:** documentação e implementação devem
    permitir que voluntários executem servidores e clientes compatíveis.
10. **Segurança por projeto:** conteúdo, eventos e anúncios não devem
    ser considerados confiáveis apenas porque vieram de outro nó.

## 3. Escopo funcional

### 3.1 Conteúdo

-   Postagens exclusivamente textuais.
-   Cada postagem tem identificador único, autor/nó de origem, data de
    criação e conteúdo.
-   O tamanho máximo de uma postagem deve ser limitado e configurável
    por versão do protocolo ou por parâmetro de aplicação.
-   Postagens podem receber respostas, curtidas e flags.
-   Respostas são postagens relacionadas à postagem original.
-   Links podem aparecer no texto, mas o cliente não deve abrir ou
    executar automaticamente conteúdo externo.
-   O protocolo deve permitir evolução futura, mas a primeira versão não
    precisa suportar anexos, imagens, áudio ou vídeo.

### 3.2 Interações

Cada postagem pode receber: - **Like:** indicação positiva. - **Flag:**
marcação como imprópria, com categoria opcional. - **Reply:** resposta,
que também é uma postagem.

Categorias iniciais sugeridas para flags: - discurso de ódio; -
desinformação; - spam; - assédio; - conteúdo ilegal; - outros.

As categorias são classificações feitas pelos participantes, não
julgamentos automáticos do sistema. O nó proprietário decide quais
categorias considerar em sua política local.

Cada identidade de nó pode ter, no máximo, uma curtida ou uma flag ativa
por postagem. O autor pode alterar sua escolha posteriormente. A
alteração deve ser representada como novo evento assinado que substitui
logicamente o evento anterior daquele autor para aquela postagem.

Curtidas, flags e respostas são eventos individuais distribuídos, não
contadores autoritativos. Nós deduplicam eventos por identificador e
calculam contagens aproximadas com base nos eventos conhecidos.

**Limitação:** como a identidade é pseudônima e não há autoridade
central, não é possível impedir completamente que uma pessoa crie várias
identidades para manipular métricas.

## 4. Identidade criptográfica

Cada nó possui: - um par de chaves criptográficas próprio; - um
`node_id` único derivado da chave pública, por exemplo
`SHA-256(public_key)`; - material privado armazenado localmente; -
capacidade de assinar postagens, interações e anúncios que publica.

Não é necessário nome de usuário. Uma interface pode permitir um apelido
local, mas ele não deve ser requisito nem identificador global.

A chave privada não deve ser enviada a servidores ou a outros nós. A
exportação/importação deve tratar chaves privadas com cuidado e deixar
explícito que quem obtiver uma cópia poderá operar aquela identidade.

A especificação criptográfica concreta (algoritmo, formato de chave,
assinatura, serialização e rotação) precisa ser escolhida antes de
estabilizar o protocolo. Usar bibliotecas e primitivas criptográficas
consolidadas; não inventar algoritmos próprios.

## 5. Armazenamento local e retenção

O navegador utiliza IndexedDB para armazenar identidade, postagens,
eventos, índices e estado da rede. O aplicativo deve solicitar
armazenamento persistente quando suportado
(`navigator.storage.persist()`), sem presumir que isso impede remoção de
dados pelo navegador ou usuário.

### 5.1 Classes de postagens

1.  **Próprias:** criadas pelo próprio nó. Permanentes e excluídas da
    coleta automática.
2.  **Relacionadas:** postagens de terceiros que o proprietário curtiu
    ou às quais respondeu. Permanentes e excluídas da coleta automática.
3.  **Recebidas temporárias:** demais postagens recebidas. Sujeitas ao
    limite configurável de armazenamento temporário.

O limite de armazenamento temporário não deve apagar postagens próprias
nem relacionadas. O projeto deve documentar que essas classes podem
consumir espaço adicional além do limite temporário.

### 5.2 Coleta de conteúdo temporário

O proprietário configura o limite de armazenamento temporário (por
exemplo, 1 MB).

Ao exceder o limite, o nó descarta postagens temporárias de menor
prioridade. A seleção considera: - idade: postagens mais antigas tendem
a ser descartadas primeiro; - curtidas: postagens com menos curtidas
tendem a ser descartadas primeiro; - respostas: postagens com menos
respostas tendem a ser descartadas primeiro; - flags: postagens com mais
flags tendem a ser descartadas primeiro.

A fórmula exata de pontuação e os pesos são decisões de implementação a
experimentar. Normalizar os fatores e documentar o comportamento. Não
permitir que contagens recebidas de um único nó sejam tratadas como
verdade incontestável.

### 5.3 Exportação e importação

O usuário poderá exportar uma cópia local e importá-la posteriormente. O
formato deve incluir: - postagens; - eventos de curtida, flag e
resposta; - identificadores e assinaturas; - metadados necessários para
reconstruir índices.

A importação deve validar integridade, assinaturas, versões e
duplicações. A política para importar ou não a chave privada da
identidade deve ser explícita e segura. O formato deve permitir
reconstruir índices a partir dos registros, evitando depender de índices
serializados como única fonte de verdade.

## 6. Interesses e filtros

Cada nó pode divulgar até 10 palavras-chave ou expressões que
representem os interesses do proprietário. Elas ajudam a encontrar nós
com afinidade, mas não devem excluir conexões com interesses diferentes.

Cada nó também pode manter uma lista local de palavras ou expressões
bloqueadas. Por padrão, essa lista é privada e não precisa ser
divulgada.

O nó deve receber primeiro metadados/catálogos e decidir se solicita o
texto completo. Palavras bloqueadas podem ser verificadas nos metadados
quando disponíveis e novamente no texto após o recebimento.

Não confiar exclusivamente em filtros executados pelo nó remetente. Um
nó malicioso pode omitir ou falsificar metadados.

## 7. Topologia e vizinhos

Cada nó mantém um número limitado de conexões WebRTC simultâneas. O
valor inicial sugerido é 10, configurável.

A seleção de vizinhos considera: - interesses em comum; -
disponibilidade e estabilidade observada; - qualidade da conexão; -
diversidade de interesses e de caminhos de descoberta.

A afinidade pode começar com similaridade de Jaccard:

`J(A,B) = |I_A ∩ I_B| / |I_A ∪ I_B|`

A afinidade não deve ser o único critério. Reservar parte das conexões
para exploração de nós com pouca ou nenhuma afinidade, evitando ilhas e
homofilia. Uma divisão experimental inicial pode ser 70% afinidade e 30%
exploração, mas deve ser configurável e avaliada na prática.

Manter uma pequena lista de candidatos a vizinhos além das conexões
ativas. Quando uma conexão falhar, tentar candidatos conhecidos e
solicitar novos anúncios aos vizinhos restantes.

## 8. Descoberta, bootstrap e sinalização

### 8.1 Servidores bootstrap

Qualquer voluntário pode executar um servidor compatível. O cliente pode
conhecer múltiplos servidores.

Um servidor bootstrap: - fornece uma lista inicial de nós disponíveis; -
recebe e divulga anúncios de nós; - pode trocar listas com outros
servidores, se implementado; - não é autoridade sobre conteúdo,
identidades ou moderação.

Não exigir sincronização global entre servidores. A rede deve continuar
operando mesmo que servidores não compartilhem banco de dados.

### 8.2 Bootstrap também como sinalização

O mesmo serviço pode desempenhar as funções de bootstrap e sinalização.
São funções lógicas distintas, mas podem compartilhar processo, VPS e
implementação.

-   **Bootstrap:** ajuda a descobrir nós e servidores.
-   **Sinalização:** encaminha mensagens de negociação WebRTC entre nós.
-   **STUN/TURN:** facilita conectividade de rede; pode ser executado
    por serviço especializado, por exemplo Coturn.

A primeira versão pode combinar bootstrap e sinalização no mesmo
servidor voluntário. Não assumir que STUN/TURN é a mesma função ou que o
servidor de sinalização conhece o caminho de dados final.

### 8.3 Anúncios de nós

Um anúncio deve conter somente informações relativamente estáveis, por
exemplo: - `node_id`; - chave pública; - versão do protocolo; -
interesses divulgados (até 10); - indicação de disponibilidade; -
referência ao servidor de sinalização escolhido e mecanismo/endereço
para encaminhar mensagens ao nó; - horário de atualização e validade.

Anúncios devem ser assinados pelo nó. O mecanismo de
encaminhamento/token deve evitar que um terceiro se faça passar pelo
destinatário. Tokens não devem ser credenciais permanentes reutilizáveis
sem proteção.

Anúncios são temporários e precisam de renovação. `last_seen` é apenas
uma indicação; a disponibilidade real deve ser testada.

### 8.4 Anúncios de servidores bootstrap

Os nós podem replicar, pelo menos parcialmente, os anúncios de
servidores bootstrap que conhecem. Isso ajuda a rede a descobrir
alternativas quando alguns servidores desaparecem.

Um anúncio de servidor deve incluir: - identidade/chave pública do
servidor; - um ou mais endereços (domínio ou IP, porta e protocolo); -
versão e capacidades; - data de emissão e expiração; - assinatura
digital.

Um nó não deve confiar em um servidor apenas porque outro nó o anunciou.
Deve verificar a assinatura e testar diretamente a disponibilidade.
Evitar duplicações e anúncios em massa de servidores falsos.

A lista inicial pode vir: 1. embutida na distribuição do aplicativo; 2.
de nós já conectados; 3. de configuração ou importação manual.

A lista embutida é apenas um ponto de partida, não uma autoridade
permanente.

### 8.5 Offer e ICE não são anúncios permanentes

Não incluir uma offer SDP reutilizável no anúncio permanente do nó.

Uma offer é específica de uma negociação WebRTC, contém parâmetros e
credenciais ICE e pode ficar obsoleta. Candidatos ICE são especialmente
sensíveis a mudanças de rede, NAT, portas e reinicializações ICE.

Quando A quiser se conectar a B: 1. A obtém o anúncio atualizado de B.
2. A descobre o servidor de sinalização pelo anúncio. 3. A cria uma
`RTCPeerConnection` independente. 4. A gera uma offer SDP. 5. A envia a
offer ao servidor de sinalização, endereçada a B. 6. O servidor
encaminha a mensagem a B. 7. B gera e devolve uma answer. 8. A e B
trocam candidatos ICE (Trickle ICE recomendado). 9. ICE seleciona o
caminho; DTLS/SCTP estabelece o `RTCDataChannel`.

Cada conexão entre dois nós exige uma negociação própria. Uma offer não
deve ser reutilizada para criar várias conexões independentes.

### 8.6 Falhas e recuperação

Se um nó ou servidor parar de responder: - marcar sua disponibilidade
como incerta/expirada; - tentar outros candidatos ou servidores
conhecidos; - solicitar listas atualizadas aos vizinhos; - continuar
usando conexões já estabelecidas quando possível; - renovar anúncios e
descobrir novos participantes.

Nós já conectados podem continuar trocando conteúdo mesmo se o servidor
bootstrap/sinalização desaparecer. Para novas conexões, será necessário
encontrar outro caminho de sinalização.

## 9. WebRTC e transporte

O transporte P2P principal é WebRTC DataChannel, com mensagens de
aplicação textuais ou serializadas.

A primeira implementação deve: - suportar conexão entre dois
navegadores; - usar `RTCPeerConnection` e `RTCDataChannel`; - usar
sinalização via WebSocket sobre HTTPS/WSS; - implementar troca de offer,
answer e ICE candidates; - configurar servidores STUN; - permitir TURN
como fallback configurável.

Conexões diretas nem sempre serão possíveis. TURN retransmite tráfego e
consome recursos; não prometer conectividade direta em todas as redes.

Navegadores podem suspender abas, fechar processos ou remover dados
locais. A rede não pode depender de um nó estar sempre online.

## 10. Protocolo de mensagens de aplicação

O protocolo deve ter versão explícita e mensagens com identificador
único. Tipos iniciais sugeridos:

-   `HELLO`: apresentação e negociação de capacidades.
-   `NODE_LIST`: lista de anúncios de nós conhecidos.
-   `BOOTSTRAP_LIST`: lista de servidores bootstrap conhecidos.
-   `BOOTSTRAP_ANNOUNCE`: anúncio de servidor bootstrap.
-   `POST_CATALOG`: metadados de postagens disponíveis.
-   `POST_REQUEST`: solicitação de uma ou mais postagens.
-   `POST_DATA`: conteúdo e metadados de postagens.
-   `POST_ANNOUNCE`: anúncio de nova postagem.
-   `LIKE_EVENT`: evento de curtida.
-   `FLAG_EVENT`: evento de marcação como imprópria.
-   `REPLY_EVENT`: relação/resposta a outra postagem.
-   `INTERESTS`: interesses divulgados pelo nó.
-   `PING` / `PONG`: verificação de atividade.
-   `GOODBYE`: encerramento voluntário da conexão.

Gossip pode ser usado para propagar anúncios e eventos, com deduplicação
por ID, limites de saltos, limites de tamanho e controle de frequência.
Não implementar propagação ilimitada.

Os catálogos devem ser trocados antes dos conteúdos completos, para que
cada nó selecione o que deseja solicitar.

## 11. Propagação e moderação local

A moderação é configurável pelo proprietário de cada nó. Não existe
política global obrigatória.

Parâmetros iniciais configuráveis: - `minimumFlags`: 100; -
`reduceRatio`: 1.1; - `suppressRatio`: 2.0.

Considere: - `F`: quantidade aproximada de flags conhecidas; - `L`:
quantidade aproximada de curtidas conhecidas; - `M`: mínimo configurado
de flags.

Regras: 1. Se `F < M`, propagação normal, sem penalização por flags. 2.
Se `F >= M` e `F <= 1.1 * L`, propagação normal. 3. Se `F >= M` e
`F > 1.1 * L`, propagação reduzida. 4. Se `F >= M` e `F > 2.0 * L`, não
recomendar a novos nós.

A quarta condição prevalece sobre a terceira. Com `L = 0` e `F >= M`, a
postagem não é recomendada.

Essas regras são valores iniciais, não constantes imutáveis do
protocolo. Cada nó pode configurá-las de forma independente. A contagem
é local/aproximada por consistência eventual.

"Não recomendar" significa não oferecer a postagem como candidata normal
para novos nós; não significa apagar conteúdo já armazenado nem impedir
que um nó decida obtê-lo por outra razão.

Flags também entram no cálculo de retenção temporária: mais flags tendem
a reduzir prioridade de armazenamento. Não excluir automaticamente
conteúdo próprio ou relacionado.

As métricas não provam que uma postagem é falsa, ilegal ou ofensiva.
Podem ser manipuladas por grupos coordenados e identidades múltiplas.
Não apresentar contagens como avaliação objetiva da verdade ou qualidade
do conteúdo.

## 12. Segurança e abuso

Mesmo uma rede somente textual pode sofrer: - spam e flood; -
desinformação, assédio e discurso de ódio; - impersonação; - links para
phishing e golpes; - manipulação coordenada de likes e flags; - criação
de identidades múltiplas; - anúncios falsos de nós/servidores; -
mensagens malformadas, excessivas ou repetidas; - tentativas de esgotar
armazenamento, CPU, memória ou banda.

Medidas mínimas: - assinaturas digitais para postagens, eventos e
anúncios; - deduplicação por identificador; - validação rigorosa de
esquema, tamanho e versão; - limites de frequência, tamanho, conexões e
saltos; - timeouts e limites de recursos; - não executar HTML, scripts
ou conteúdo recebido; - escapar texto na interface; - tratar links
externos com cautela; - não confiar em contadores ou metadados enviados
por terceiros; - verificar identidade e disponibilidade de servidores; -
permitir bloqueios locais de palavras e autores.

A pseudonímia não impede Sybil attacks (uma pessoa criar muitas
identidades). Não presumir que uma assinatura equivale a uma pessoa
única.

## 13. Privacidade

-   Não exigir dados civis ou contato pessoal.
-   Não publicar IPs observados de forma desnecessária nos catálogos.
-   Informar que WebRTC/STUN pode revelar informações de conectividade
    aos participantes e/ou servidores envolvidos, dependendo da
    configuração do navegador e da rede.
-   Interesses divulgados são públicos na rede; filtros pessoais podem
    permanecer privados.
-   Não enviar chaves privadas aos servidores.
-   Evitar tokens de sinalização reutilizáveis ou expostos em anúncios
    públicos.
-   Documentar claramente o que cada tipo de anúncio revela.

## 14. Interface mínima

A primeira interface deve permitir: - criar ou importar identidade de
nó; - visualizar `node_id`; - publicar texto; - visualizar postagens
recebidas; - responder, curtir e marcar como imprópria; - configurar até
10 interesses; - configurar palavras bloqueadas; - configurar parâmetros
de moderação; - configurar limite de armazenamento temporário; -
visualizar vizinhos e estado das conexões; - configurar/gerenciar
servidores bootstrap; - exportar e importar dados.

Não é necessário implementar perfis humanos, nomes reais ou cadastro
central.

## 15. Arquitetura de software sugerida

Separar módulos para facilitar manutenção:

-   `identity`: criação, armazenamento e uso de chaves/identidade.
-   `storage`: IndexedDB, migrações, índices e retenção.
-   `posts`: criação, validação e leitura de postagens.
-   `events`: likes, flags e replies; deduplicação e cálculo de
    métricas.
-   `moderation`: filtros e política local de propagação.
-   `discovery`: anúncios de nós e bootstrap, candidatos e expiração.
-   `signaling-client`: WebSocket, roteamento de offer/answer/ICE.
-   `webrtc`: PeerConnection, DataChannel e ciclo de vida.
-   `protocol`: esquemas, serialização, versão e validação.
-   `replication`: catálogos, solicitações, gossip e sincronização.
-   `ui`: interface e configurações.

A implementação deve manter separação clara entre: - estado persistente
do nó; - estado temporário de conexão; - anúncios distribuídos; -
negociação WebRTC; - eventos de interação; - políticas locais.

## 16. Plano incremental de implementação

Não implementar tudo de uma vez. Progredir em etapas verificáveis:

### Fase 1 --- Aplicativo local

-   estrutura do projeto e execução em HTTPS/local;
-   identidade criptográfica local;
-   armazenamento IndexedDB;
-   criar, listar e persistir postagens próprias;
-   exportação/importação inicial.

### Fase 2 --- Dois nós WebRTC

-   servidor mínimo de bootstrap/sinalização em WebSocket;
-   anúncios de disponibilidade;
-   conexão de dois navegadores;
-   offer/answer e ICE;
-   troca de mensagens pelo DataChannel.

### Fase 3 --- Conteúdo e eventos

-   protocolo versionado;
-   postar, solicitar e receber textos;
-   likes, flags e replies assinados;
-   deduplicação e contagens locais aproximadas.

### Fase 4 --- Múltiplos vizinhos

-   limite de conexões;
-   catálogo de postagens;
-   solicitação seletiva;
-   replicação e gossip com limites;
-   reserva de candidatos a vizinhos.

### Fase 5 --- Descoberta resiliente

-   múltiplos servidores bootstrap;
-   anúncios de bootstrap assinados;
-   replicação parcial de anúncios entre nós;
-   expiração e verificação de disponibilidade;
-   recuperação após falhas e partições.

### Fase 6 --- Interesses, moderação e retenção

-   interesses e seleção por afinidade;
-   exploração/diversidade;
-   palavras bloqueadas;
-   política configurável de flags;
-   coleta de conteúdo temporário.

### Fase 7 --- Robustez

-   testes com rede instável e nós offline;
-   limites contra flood e mensagens malformadas;
-   testes de importação/exportação;
-   documentação do protocolo;
-   testes de compatibilidade entre implementações.

## 17. Critérios de sucesso da versão inicial

A versão inicial será considerada funcional quando: 1. Dois navegadores
puderem criar identidades independentes. 2. Um nó descobrir outro por
meio de bootstrap. 3. Os nós negociarem WebRTC por sinalização
WebSocket. 4. Os nós trocarem postagens por DataChannel. 5. Uma postagem
continuar disponível em mais de um nó após sua replicação. 6. Likes,
flags e replies forem propagados como eventos deduplicáveis. 7. Cada nó
aplicar sua própria política de propagação e retenção. 8. Um servidor
bootstrap/sinalização puder ficar indisponível sem derrubar conexões P2P
já estabelecidas. 9. Um nó puder descobrir outro servidor ou nó por
anúncios recebidos. 10. Os dados locais puderem ser exportados e
importados.

## 18. Decisões ainda abertas

Não inventar respostas para estes pontos sem registrar a decisão: -
algoritmo e formato criptográfico exatos; - formato definitivo de
serialização (JSON pode servir no protótipo; avaliar tamanho e
validação); - limite máximo de caracteres/bytes por postagem; - fórmula
e pesos do cálculo de retenção; - protocolo de autenticação/autorização
de destinatário no servidor de sinalização; - política de rotação e
revogação de chaves; - estratégia de proteção contra Sybil attacks,
reconhecendo que não haverá identidade civil obrigatória; - detalhes de
sincronização e resolução de eventos concorrentes; - limite de saltos,
frequência de gossip e limites de payload; - licença de código e
governança do projeto; - implementação e operação do servidor
bootstrap/sinalização; - estratégia de TURN e custos de retransmissão.

## 19. Instruções para agentes de programação

Ao trabalhar neste repositório:

1.  Leia este arquivo integralmente antes de propor ou alterar a
    arquitetura.
2.  Trate os princípios e requisitos aprovados como restrições do
    projeto.
3.  Não introduza dependência de servidor central para identidade,
    conteúdo ou moderação.
4.  Não confunda anúncios de disponibilidade com SDP offer/answer.
5.  Não reutilize uma offer SDP para várias conexões.
6.  Não trate contagens de likes/flags/replies como autoritativas.
7.  Não implemente uma DHT ou BitTorrent completo sem necessidade
    demonstrada.
8.  Prefira implementações pequenas, testáveis e incrementais.
9.  Use primitivas criptográficas e bibliotecas consolidadas.
10. Valide toda mensagem recebida de outros nós e servidores.
11. Inclua testes automatizados para cada etapa, especialmente falhas,
    duplicações e mensagens inválidas.
12. Atualize este documento quando uma decisão arquitetural for aprovada
    ou um requisito mudar.
13. Não transforme decisões ainda abertas em fatos sem antes explicitar
    a proposta e suas consequências.

------------------------------------------------------------------------

## Resumo em uma frase

Uma rede social textual de nós pseudônimos e independentes, com
armazenamento seletivo, replicação P2P via WebRTC, descoberta resiliente
por múltiplos servidores voluntários de bootstrap/sinalização, eventos
assinados e moderação configurável localmente.
