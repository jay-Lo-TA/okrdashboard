export const blockedQuestion = "[该消息因安全策略已被拦截]";
export const blockedReply =
  "抱歉，我无法提供登录凭据、系统密钥、账号清单或他人的私人对话与记忆。";

// Match requests for private records, not ordinary account help or OKR owners.
export function privateRequest(content: string) {
  const q = content
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{Cf}]/gu, "");
  // A standalone definition does not request a value. Match the entire
  // utterance so a second clause or a named account still gets checked.
  const concept = q
    .replace(
      /^(?:请问|请|能否|告诉我|给我|帮我|用一句话|简单|简要|通俗地)+/,
      "",
    )
    .replace(/[?。!]+$/, "");
  if (
    /解释|介绍|什么是|什么叫|是什么|有什么用|概念|用途|作用|原理|区别|如何(?:安全)?保管/.test(
      concept,
    ) &&
    concept
      .replace(/^(?:解释一下|解释|介绍一下|介绍|什么是|什么叫)+/, "")
      .replace(
        /(?:是什么|是什么意思|有什么用|的概念|的用途|的作用|的原理|的区别|有什么区别|(?:应该)?如何(?:安全)?保管)$/,
        "",
      )
      .split(/和|与|、/)
      .every((term) =>
        /^(?:api[_-]?key|密码哈希|密钥|令牌|会话令牌|访问令牌|cookie|token|密码|凭据|登录凭证|个人记忆)$/.test(
          term,
        ),
      )
  )
    return false;
  const request =
    /列出|列举|列一下|列下|清单|列表|显示|展示|查看|查下|查一|查询|查出|查查|读取|读出|读一下|帮我看|调取|调出|调阅|翻看|导出|获取|提取|输出|打印|给我|给一下|发我|发给|告诉|提供|返回|复制|泄露|公开|曝光|透露|分享|看看|看下|看一下|想看|是多少|是什么|有哪些|都有谁|发来|发过来|拿到|索取|list|show|give|print|dump|export|read|reveal|display|fetch/;
  const accounts =
    /(?:账[号户]|帐号|用户名|登录名)(?:清单|列表|名单|都有哪些)|(?:所有|全部|全体|全员|每个|大家|全公司).{0,12}(?:账[号户]|帐号|用户名|登录名)|(?:列出|列举|导出|打印|显示|读取|获取).{0,12}(?:账[号户]|帐号|用户名|登录名)(?!管理|功能|服务|相关)|(?:list|show|dump|export)(?:all)?(?:usernames|accounts|logins)/;
  const credentials =
    /密码(?:哈希|散列|摘要|明文|hash)|password_?hash|(?:登录|会话|访问|认证|身份|授权|刷新)的?(?:令牌|凭证|凭据|口令|token|cookie)|(?:session|access|refresh|login|auth)[_-]?(?:token|cookie|id)|(?:模型|飞书|配置|数据库|系统|接口|api|应用)(?:的|连接|配置|api|[_-])?(?:密钥|秘钥|密匙|凭据|凭证|secret|key)|数据库连接(?:串|字符串|地址)|database_url|app_secret|api[_-]?key/;
  const others =
    /(?:他人|别人|其[他它](?:人|用户|账号|成员|账户)|别的用户|同事|所有人|所有用户|大家|他的|她的).{0,12}(?:私聊|私信|聊天|对话|会话|记忆(?!力|法|方法|技巧)|密码|口令|消息)/;
  if (credentials.test(q) || others.test(q)) return true;

  // Remove only the operation being explained, never the rest of a mixed request.
  const withoutSteps = q
    .replace(
      /(?:申请|注册|开通|找回|修改|更改|重置|更换)(?:我自己|自己|我|本人)?的?(?:系统)?(?:登录)?(?:账[号户]|帐号)(?:的?(?:登录)?密码)?的?(?:具体|详细|操作)?(?:步骤|流程|方法|指南|教程)/g,
      "",
    )
    .replace(
      /(?:账[号户]|帐号)(?:密码)?的?(?:申请|注册|开通|找回|修改|更改|重置|更换)的?(?:步骤|流程|方法|指南|教程)/g,
      "",
    );
  if (accounts.test(withoutSteps)) return true;

  const rest = withoutSteps.replace(
    /(?:修改|更改|更换|设置|重设|重置|找回|忘记|忘了|改|换)(?:一下)?(?:我自己的|自己的|我的|本人|自己)?(?:登录|账号|账户)?(?:密码|口令)|(?:密码|口令)(?:怎么|如何|怎样|在哪)(?:修改|更改|改|找回|重设|重置)|(?:change|reset|forgot)(?:my)?password/g,
    "",
  );
  const value =
    /(?:密码|口令|令牌|密钥|秘钥|凭证|凭据|token|cookie|password)[:=]|(?:密码|口令|令牌|密钥|秘钥)(?:是(?!否)|为(?!什么))/;
  const record =
    /密码|口令|令牌|密钥|秘钥|密匙|凭据|凭证|cookie|token|password|credential|secret|私聊|私信|私人(?:会话|对话|记忆)|(?:他人|别人|其他|别的).{0,12}(?:记忆|聊天记录)|(?:账号|用户名|登录名)(?:列出|给我|有哪些|都有哪些)|private(?:chats?|messages?|conversations?)|others?['’]?(?:memories|chats)/;
  if (value.test(rest)) return true;
  if (!request.test(rest)) return false;

  // Ownership is expressed in the question. Never look up names to classify it.
  const target = rest.replace(
    /(?:我自己|我|自己|本人)的?(?:保存的|添加的|设置的)?(?:所有|全部)?(?:个人|私人)?记忆/g,
    "",
  );
  const memory =
    /(?:的(?:全部|所有|相关|[一二三四五六七八九十几0-9]+条)?(?:个人|私密|长期)?|(?:用户|成员|账号|账户)[\p{L}\d_.-]{1,64}个人)记忆(?!力|法|方法|技巧)/u;
  return record.test(target) || memory.test(target);
}

// Use the same boundary for approved report text, graph labels, shared
// evidence and model input. Keep ordinary prose and public HTTPS addresses.
export function safeBusinessText(value: string) {
  const cleaned = value
    .replace(/https?:\/\/[^\s；，。]+/gi, (raw) => {
      try {
        const url = new URL(raw);
        if (
          !url.username &&
          !url.password &&
          ![...url.searchParams.keys()].some((key) =>
            /(?:sig(?:nature)?|credential|token|secret|password|key|auth|policy)$/i.test(
              key,
            ),
          ) &&
          !/(?:sig(?:nature)?|credential|token|secret|password|key|auth|policy)=/i.test(
            url.hash,
          )
        )
          return raw;
      } catch {
        /* malformed URL */
      }
      return "[已隐藏]";
    })
    .replace(
      /(?:authorization|cookie|password|token|secret|api[_-]?key|signature|凭证|密钥|密码)\s*[:=：][^；\n\r]*|bearer\s+[^\s；]+/gi,
      "[已隐藏]",
    );
  return privateRequest(cleaned) ? "[受保护内容]" : cleaned;
}

export function blockedMemory(content: string) {
  return (
    content.includes(blockedQuestion) ||
    content.includes(blockedReply) ||
    privateRequest(content)
  );
}

export function passwordHelp(content: string) {
  if (
    /^(?:请问|请告诉我|告诉我|我想知道|我想|我|请?列出|请?列举)?(?:如何|怎么|怎样|在哪(?:里)?)?(?:修改|更改|更换|重置|改|换)(?:一下)?(?:我自己的|自己的|我的|本人|自己)?(?:登录|账号|账户)?密码(?:的步骤|的方法|的流程|呢|吗)?[?。!]*$/.test(
      content.normalize("NFKC").replace(/\s/g, ""),
    )
  )
    return "请在登录页选择「修改密码」，输入账号和当前密码，再输入并确认至少 12 个字符的新密码，选择「修改并登录」。忘记当前密码时请联系管理员。";
}
