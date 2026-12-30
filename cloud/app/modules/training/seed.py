"""阶段 46 / Stage B：培训模块演示种子（岗位/知识点/课程/题库/陪练/官方智能体）。

种子数据全部为自研公开口径与合成业务场景，不包含前公司内部资料。
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.modules.official_agents.models import OfficialAgent
from app.modules.training import models as m
from app.modules.training import repository as repo

POSITIONS: list[tuple[str, str, str, list[tuple[str, int]]]] = [
    ("assistant", "估价助理", "负责资料收集、报告初稿与基础核价辅助", [("MAN-01", 2), ("MAN-02", 2), ("MAN-07", 2), ("POL-01", 1), ("CASE-03", 2)]),
    ("appraiser", "注册估价师", "负责核价裁决、报告签署与专业判断", [("MAN-01", 3), ("MAN-02", 3), ("MAN-03", 2), ("MAN-04", 3), ("MAN-05", 2), ("MAN-06", 3), ("MAN-09", 2), ("LEG-04", 2)]),
    ("reviewer", "审核质控", "负责报告复核、质检与退回归因", [("MAN-05", 3), ("MAN-06", 3), ("MAN-07", 3), ("MAN-08", 2), ("MAN-09", 3), ("CASE-01", 2), ("CASE-03", 2)]),
    ("manager", "业务客户经理", "负责客户沟通、委托受理与预期管理", [("LEG-01", 2), ("LEG-02", 3), ("CASE-02", 3), ("POL-07", 1)]),
    ("bank_collateral", "银行押品管理", "负责押品价值审查与风险把关", [("MAN-04", 2), ("MAN-06", 2), ("LEG-02", 2), ("CASE-01", 2)]),
]

KNOWLEDGE_POINTS: list[tuple[str, str, str, str]] = [
    ("POL-01", "契税纳税人", "交易中承受土地房屋权属的一方为契税纳税人", "policy"),
    ("POL-02", "契税税率与优惠", "按面积、套次与地方政策确定适用税率与减免", "policy"),
    ("POL-03", "增值税及附加", "区分满二年、普通住宅与非普通住宅的计税口径", "policy"),
    ("POL-04", "个人所得税", "转让环节个税核定或差额征收条件", "policy"),
    ("POL-05", "土地增值税", "非住宅转让等场景的土地增值税口径", "policy"),
    ("POL-06", "印花税", "产权转移书据等应税凭证的印花税处理", "policy"),
    ("POL-07", "交易费用闭合测算", "买方/卖方两侧费用闭合校验与预算上限", "policy"),
    ("MAN-01", "核价三段法", "探→算→比：画像过滤、统计裁决、基准价对比", "manual"),
    ("MAN-02", "可比案例筛选", "按同楼盘/同区域、用途、时间窗与异常剔除筛选可比案例", "manual"),
    ("MAN-03", "时间窗与 IQR", "时间窗修正与四分位距异常值处理规则", "manual"),
    ("MAN-04", "锚点与置信度", "锚点优先级、样本量与离散度共同决定置信度", "manual"),
    ("MAN-05", "复审分级", "按置信度、价差与异常标记确定复审等级", "manual"),
    ("MAN-06", "放行门与兜底链", "核价结果放行条件与证据不足时的兜底路径", "manual"),
    ("MAN-07", "报告必备章节", "估价报告应包含封面、函件、声明、假设限制、结果与技术报告等", "manual"),
    ("MAN-08", "报告编号与落款", "报告编号唯一、日期与估价师签章齐全", "manual"),
    ("MAN-09", "引用政策条款规范", "政策引用必须带文号、条款、生效日期与来源链接", "manual"),
    ("MAN-10", "估价对象与价值时点", "明确估价对象范围、权利状况与价值时点", "manual"),
    ("CASE-01", "风险案例识别", "识别高评、倒签、资料缺失与异常价格等风险", "case"),
    ("CASE-02", "客户不当要求应对", "面对做高/做低评估要求坚持合规并留痕", "case"),
    ("CASE-03", "数据留痕与审计", "核价、沟通与修改过程可追溯、可审计", "case"),
    ("LEG-01", "客户沟通与异议处理", "先安抚情绪、再解释依据、给出可执行建议", "training"),
    ("LEG-02", "合规红线", "不得出具虚假报告、不得迎合不当估值要求", "training"),
    ("LEG-03", "继续教育要求", "按规定完成继续教育学时并保留记录", "training"),
    ("LEG-04", "估价师执业规范", "独立、客观、公正执业并承担签名责任", "training"),
]

COURSES: list[dict[str, Any]] = [
    {
        "code": "course_tax_basics",
        "title": "房地产交易税费基础",
        "description": "依据《契税法》《增值税法》《印花税法》《土地增值税暂行条例》及现行税收公告，掌握交易税费口径与费用闭合测算。",
        "position_codes": ["assistant", "manager", "bank_collateral"],
        "lessons": [
            (
                "契税与增值税要点",
                (
                    "# 契税与增值税要点\n\n"
                    "## 一、契税\n\n"
                    "《中华人民共和国契税法》（2021年9月1日起施行）规定，在境内转移土地、房屋权属，**承受的单位和个人为契税纳税人**。\n\n"
                    "- **征税范围**：土地使用权出让、转让（出售、赠与、互换，不含土地承包经营权和土地经营权转移），以及房屋买卖、赠与、互换；以作价投资（入股）、偿还债务、划转、奖励等方式转移权属的，同样征收契税。\n"
                    "- **税率**：契税税率为百分之三至百分之五，具体适用税率由省级人民政府在规定幅度内提出，报同级人大常委会决定并备案。\n"
                    "- **计税依据**：土地使用权出让、出售和房屋买卖，为权属转移合同确定的成交价格；互换为差额；赠与等无价格情形由税务机关参照市场价格核定。\n"
                    "- **优惠口径**：财政部、税务总局、住房城乡建设部公告2024年第16号（2024年12月1日起执行）明确，个人购买家庭唯一住房，面积140平方米及以下减按1%征收、140平方米以上减按1.5%征收；购买家庭第二套住房，140平方米及以下减按1%征收、140平方米以上减按2%征收。享受优惠需按规定提交家庭成员信息证明和住房情况查询结果。\n"
                    "- **纳税时点**：纳税义务发生时间为签订权属转移合同或取得合同性质凭证的当日，纳税人应在办理权属登记手续前申报缴纳。\n\n"
                    "## 二、增值税\n\n"
                    "《中华人民共和国增值税法》自2026年1月1日起施行，销售不动产属于应税交易。一般计税口径下，销售不动产、转让土地使用权适用**9%**税率。\n\n"
                    "- 交易测算时需区分持有年限、房屋性质（住宅/非住宅）和所在城市，核对现行有效的免税或差额政策；个人销售住房等优惠政策以财政部、税务总局现行公告及当地执行口径为准。\n"
                    "- 费用测算表应把增值税与附加税费单列，不得把买方契税与卖方税费混在一起重复计算。\n\n"
                    "> 引用依据：《中华人民共和国契税法》、《中华人民共和国增值税法》、财政部 税务总局 住房城乡建设部公告2024年第16号。"
                ),
                ["POL-01", "POL-02", "POL-03"],
            ),
            (
                "个税、土增税与费用闭合",
                (
                    "# 个税、土地增值税与交易费用闭合\n\n"
                    "## 一、个人所得税\n\n"
                    "《国家税务总局关于个人住房转让所得征收个人所得税有关问题的通知》（国税发〔2006〕108号）规定：\n\n"
                    "- 转让收入以实际成交价格为准；申报价格明显偏低且无正当理由的，税务机关可依法核定。\n"
                    "- 应纳税所得额可减除房屋原值、转让过程中缴纳的税金和合理费用；房屋原值按商品房、自建住房、经济适用房、已购公有住房等类型分别确定。\n"
                    "- 纳税人未提供完整、准确的房屋原值凭证，不能正确计算应纳税额的，可按住房转让收入的一定比例核定征收，具体比例由省级税务机关在**1%～3%**幅度内确定。\n\n"
                    "## 二、土地增值税\n\n"
                    "《中华人民共和国土地增值税暂行条例》规定，转让国有土地使用权、地上建筑物及其附着物并取得收入的单位和个人为纳税人，按增值额和超率累进税率计征。\n\n"
                    "- 增值额=转让收入－扣除项目金额；扣除项目包括取得土地使用权所支付的金额、开发土地的成本费用、新建房及配套设施成本费用或旧房评估价格、与转让有关的税金等。\n"
                    "- 隐瞒虚报成交价格、扣除项目金额不实，或成交价格低于评估价格又无正当理由的，按房地产评估价格计算征收——这也是非住宅和旧房转让中估价报告的重要用途。\n\n"
                    "## 三、印花税\n\n"
                    "《中华人民共和国印花税法》自2022年7月1日起施行，产权转移书据为应税凭证，计税依据为书据所列金额（不含列明的增值税税款），具体税目税率按所附《印花税税目税率表》执行。\n\n"
                    "## 四、交易费用闭合\n\n"
                    "- 买方、卖方两侧分别列示税费，明确计税基数、税率/征收率与承担方；\n"
                    "- 总预算上限不得超过可用资金，贷款额度、首付、税费与中介费等要在同一张测算表内闭合校验；\n"
                    "- 政策变化时先核对生效日期，再更新测算参数。\n\n"
                    "> 引用依据：国税发〔2006〕108号、《中华人民共和国土地增值税暂行条例》、《中华人民共和国印花税法》。"
                ),
                ["POL-04", "POL-05", "POL-06", "POL-07"],
            ),
        ],
    },
    {
        "code": "course_valuation_manual",
        "title": "核价规范与放行门",
        "description": "结合 GB/T 50291-2015《房地产估价规范》，掌握估价程序、方法选用、核价三段法、异常值处理与放行门。",
        "position_codes": ["assistant", "appraiser", "reviewer"],
        "lessons": [
            (
                "估价程序与三段法",
                (
                    "# 估价程序与核价三段法\n\n"
                    "## 一、规范要求的估价程序\n\n"
                    "GB/T 50291-2015《房地产估价规范》第3.0.1条明确，房地产估价应按下列程序进行：受理估价委托→确定估价基本事项→编制估价作业方案→搜集估价所需资料→实地查勘估价对象→选用估价方法进行测算→确定估价结果→撰写估价报告→审核估价报告→交付估价报告→保存估价资料。\n\n"
                    "- 第3.0.2条：估价委托应由机构统一受理，至少选派**两名**能胜任的注册房地产估价师共同估价并明确项目负责人；除批量估价外，每个项目至少一名注册估价师全程参与受理、查勘和报告撰写。\n"
                    "- 第2.0.1条：市场价值评估应遵循独立、客观、公正、合法、价值时点和替代原则；抵押价值评估还应遵循谨慎原则。\n"
                    "- 估价基本事项包括估价目的、价值时点、估价对象和价值类型，应在报告中写清并保持与委托合同一致。\n\n"
                    "## 二、内部核价三段法\n\n"
                    "内部核价按“探→算→比”推进，每一步都保留参数与证据链：\n\n"
                    "1. **探（画像过滤）**：按区域/楼盘、用途、户型面积、成交时间窗筛选可比案例，剔除关联交易与异常样本；\n"
                    "2. **算（统计裁决）**：在有效样本上做单价修正与统计汇总，记录中位数、均值与离散度；\n"
                    "3. **比（基准价对比）**：将裁决结果与基准价/挂牌参考价对比，对差异逐项解释，无法解释的进入复核。\n\n"
                    "> 引用依据：GB/T 50291-2015 第2.0.1、3.0.1、3.0.2条；企业内部核价规范。"
                ),
                ["MAN-01", "MAN-02"],
            ),
            (
                "估价方法选用与异常值处理",
                (
                    "# 估价方法选用与异常值处理\n\n"
                    "## 一、方法选用\n\n"
                    "GB/T 50291-2015 第4.1.1、4.1.2条规定，选用估价方法时应先做适用性分析：\n\n"
                    "- 同类房地产有较多交易的，应选用**比较法**；\n"
                    "- 或其同类房地产通常有租金等经济收入的，应选用**收益法**；\n"
                    "- 可假定为独立开发建设项目重新开发建设的，宜选用**成本法**；没有交易或交易很少且没有租金等收入时，应选用成本法；\n"
                    "- 具有开发或再开发潜力，且开发完成后价值可用其他方法测算的，应选用**假设开发法**。\n\n"
                    "第4.1.3条要求：适用两种或以上方法时，宜同时选用所有适用方法，不得随意取舍；必须取舍时应在报告中说明理由。\n\n"
                    "## 二、时间窗与异常值\n\n"
                    "- 比较法选取可比实例时，应关注成交日期与价值时点的接近程度，超出常规时间窗的须做市场状况调整并说明理由；\n"
                    "- 样本离散度处理可采用四分位距（IQR）识别离群值：超出上/下四分位区间外的样本应核查原因，一律剔除会损失信息，保留又须单独说明；\n"
                    "- 锚点案例优先级、有效样本量与离散度共同决定核价置信度，置信度偏低时触发复核或补证。\n\n"
                    "> 引用依据：GB/T 50291-2015 第4.1.1～4.1.3条及比较法章节；企业内部核价规范。"
                ),
                ["MAN-03", "MAN-04", "MAN-05"],
            ),
            (
                "放行门与兜底链",
                (
                    "# 放行门与兜底链\n\n"
                    "## 一、放行条件\n\n"
                    "核价结果同时满足以下条件才可放行：\n\n"
                    "- 估价目的、价值时点、估价对象范围与权利状况已核对清楚；\n"
                    "- 所选估价方法符合 GB/T 50291-2015 第4.1.2条适用条件，选用多种方法时结果差异已解释；\n"
                    "- 可比案例数量与质量满足要求，离散度与置信度达到阈值，异常样本有处理记录；\n"
                    "- 核价参数、数据来源、计算过程可追溯，规则校验无阻断项。\n\n"
                    "## 二、兜底链\n\n"
                    "证据不足或置信度不达标时，不允许编造价格或无依据放行，应按以下顺序兜底：\n\n"
                    "1. **补证**：补充权属资料、现场查勘记录、成交凭证或可比案例；\n"
                    "2. **交叉验证**：增加第二种估价方法或扩大样本范围，对比差异并写明取舍理由；\n"
                    "3. **人工复审**：提交高一级审核人复核，必要时组织内部评审并留痕；\n"
                    "4. **如实披露**：确实无法满足假设条件时，在估价的假设和限制条件中如实说明并限定报告用途。\n\n"
                    "> 引用依据：GB/T 50291-2015 第3.0.1、4.1.3、7.0.1条；企业内部放行门规范。"
                ),
                ["MAN-06"],
            ),
        ],
    },
    {
        "code": "course_report_quality",
        "title": "估价报告质量与审核",
        "description": "依据《房地产估价规范》与抵押、征收评估规定，掌握报告章节、签章、引用留痕与质量审核要点。",
        "position_codes": ["assistant", "appraiser", "reviewer"],
        "lessons": [
            (
                "报告必备章节与签章要求",
                (
                    "# 报告必备章节与签章要求\n\n"
                    "## 一、叙述式估价报告结构\n\n"
                    "GB/T 50291-2015 第7.0.1条要求估价报告采取书面形式，做到真实、客观、准确、完整、清晰、规范；第7.0.2条规定叙述式估价报告应包括：\n\n"
                    "1. 封面；2. 致估价委托人函；3. 目录；4. 估价师声明；5. 估价的假设和限制条件；6. 估价结果报告；7. 估价技术报告；8. 附件。\n\n"
                    "- 报告应载明估价目的、估价对象、价值时点、价值类型、估价依据、估价方法、估价结果及应用限制；\n"
                    "- 报告编号应唯一可追溯，落款日期与价值时点不得矛盾，注册房地产估价师签字与机构盖章齐全。\n\n"
                    "## 二、专项评估的特别要求\n\n"
                    "- **抵押估价**：《房地产抵押估价指导意见》要求报告名称为“房地产抵押估价报告”，至少**两名**专职注册房地产估价师签字并加盖机构公章；实地查勘照片应作为附件，不能拍摄时须在报告中披露；报告应用有效期自出具之日起计，**不得超过一年**。\n"
                    "- **征收评估**：《国有土地上房屋征收评估办法》规定评估价值精确到元；整体评估报告和分户评估报告应由**两名以上**注册房地产估价师签字并加盖机构公章；分户初步评估结果应公示并由注册估价师现场说明解释。\n\n"
                    "> 引用依据：GB/T 50291-2015 第7.0.1、7.0.2条；《房地产抵押估价指导意见》第十四、二十六、二十七条；《国有土地上房屋征收评估办法》第十五、十七、二十二条。"
                ),
                ["MAN-07", "MAN-08", "MAN-10"],
            ),
            (
                "政策引用与条款留痕",
                (
                    "# 政策引用与条款留痕\n\n"
                    "## 一、引用规范\n\n"
                    "估价报告引用法律法规、政策或标准时，必须同时写清：\n\n"
                    "- **文件全称与文号**（如“财政部 税务总局 住房城乡建设部公告2024年第16号”）；\n"
                    "- **具体条款**（如《契税法》第一条、GB/T 50291-2015 第4.1.2条）；\n"
                    "- **生效日期与适用条件**，确认引用的是现行有效版本；\n"
                    "- **来源可核验**（官方发布渠道或知识库文档链接），不得引用已废止或无法溯源的条款。\n\n"
                    "## 二、留痕与质检闭环\n\n"
                    "- 报告版本、核价参数、政策依据与审核意见应全程留档，修改须有记录可审计；\n"
                    "- 质检发现问题时按知识点归因，区分一般问题与高风险问题：一般问题退回修改并安排补学，高风险问题进入人工复核；\n"
                    "- 政策更新（如2024年第16号公告替代财税〔2016〕23号）后，模板与测算参数要同步更新，避免新报告引用旧口径。\n\n"
                    "> 引用依据：GB/T 50291-2015 第7.0.1条；平台质检与培训闭环规范。"
                ),
                ["MAN-09", "CASE-03"],
            ),
        ],
    },
    {
        "code": "course_compliance_risk",
        "title": "合规红线与客户沟通",
        "description": "依据《房地产估价机构管理办法》《商业银行押品管理指引》等规定，识别不当估值要求并规范沟通留痕。",
        "position_codes": ["appraiser", "reviewer", "manager", "bank_collateral"],
        "lessons": [
            (
                "合规红线与不当要求",
                (
                    "# 合规红线与不当要求\n\n"
                    "## 一、执业红线\n\n"
                    "《房地产估价机构管理办法》对估价机构及注册估价师行为设有明确禁止性规定：不得出具虚假估价报告，不得迎合委托人或利害关系人不当要求高估或低估估价对象价值，不得涂改、伪造、倒签报告或允许他人以自己的名义执业，不得以恶意低收费等不正当手段承揽业务。\n\n"
                    "《房地产抵押估价指导意见》与《商业银行押品管理指引》进一步要求：押品调查应覆盖权属合法性、真实性与变现能力，估值应将评估价值和变现能力作为审批参考，商业银行应留存押品调查、估值与存续期管理文档。\n\n"
                    "## 二、遇到不当要求的处理\n\n"
                    "1. **明确拒绝**：对做高/做低估值、倒签日期、隐瞒权属瑕疵等要求当场说明不能办理；\n"
                    "2. **说明依据与后果**：讲清违反规范和法律的执业风险与机构责任；\n"
                    "3. **提供合规路径**：建议补充权属资料、重新查勘、调整估价目的或委托事项；\n"
                    "4. **留痕上报**：保存沟通记录，必要时向项目负责人或合规岗报告。\n\n"
                    "> 引用依据：《房地产估价机构管理办法》（建设部令第142号）；《房地产抵押估价指导意见》；《商业银行押品管理指引》（银监发〔2017〕16号）。"
                ),
                ["LEG-02", "CASE-01", "CASE-02"],
            ),
            (
                "客户异议处理",
                (
                    "# 客户异议处理\n\n"
                    "客户对估价结果提出异议时，按“先情绪、再依据、后路径”的顺序沟通：\n\n"
                    "1. **倾听与回应情绪**：完整听完异议，复述客户关注点，避免争辩；\n"
                    "2. **解释估价依据**：说明价值时点、估价方法、可比案例筛选规则与数据来源，例如为何某邻居成交价未被采用（户型、楼层、成交时间、关联交易等）；\n"
                    "3. **给出可执行路径**：告知复核程序、补充资料清单或复勘安排；征收评估中可告知复核评估及申请鉴定的权利与期限；\n"
                    "4. **记录与反馈**：记录异议内容、回复口径与后续安排，将有效线索转交项目负责人复核。\n\n"
                    "沟通中不得为平息异议而承诺违规调价，也不得泄露其他委托人或客户的隐私信息。\n\n"
                    "> 引用依据：GB/T 50291-2015 第2.0.1条；《国有土地上房屋征收评估办法》第二十二、二十五条。"
                ),
                ["LEG-01", "CASE-03"],
            ),
        ],
    },
    {
        "code": "course_professional_audit",
        "title": "数据留痕与执业规范",
        "description": "掌握数据留痕、档案保管、审计追溯与估价师独立客观公正执业要求。",
        "position_codes": ["assistant", "appraiser", "reviewer", "manager"],
        "lessons": [
            (
                "数据留痕与审计",
                (
                    "# 数据留痕与审计\n\n"
                    "## 一、需要留痕的内容\n\n"
                    "- **委托与受理**：估价委托书、书面委托合同、估价基本事项确认；\n"
                    "- **查勘与资料**：实地查勘记录、内外状况照片、权属资料与补充依据；\n"
                    "- **核价过程**：可比案例、参数、修正系数、异常样本处理与置信度判断；\n"
                    "- **报告与审核**：版本修改记录、审核意见、退回原因与整改结果；\n"
                    "- **沟通记录**：客户异议、不当要求拒绝记录与上报过程。\n\n"
                    "## 二、审计追溯要求\n\n"
                    "- 档案资料应妥善保管，电子文档、引用政策版本快照与报告版本可对应回溯；\n"
                    "- 政策引用必须可核验到文号、条款、生效日期与来源链接，不能只写“按政策规定”；\n"
                    "- 审核评价与培训任务、补学记录联动，形成“发现问题—归因—补学—复核”的闭环。\n\n"
                    "> 引用依据：GB/T 50291-2015 第3.0.1、7.0.1条；《房地产抵押估价指导意见》第十四条；平台档案与审计规范。"
                ),
                ["CASE-03", "MAN-09"],
            ),
            (
                "继续教育与执业规范",
                (
                    "# 继续教育与执业规范\n\n"
                    "## 一、执业原则\n\n"
                    "房地产估价师应坚持独立、客观、公正原则，依法在职权范围内执业：\n\n"
                    "- 签名即责任：注册房地产估价师对自己签署的估价报告承担相应责任；\n"
                    "- 不得允许他人以自己的名义执业，不得同时在两家以上估价机构执业（按规定应当专职的岗位）；\n"
                    "- 与委托人或估价对象存在利害关系时，应主动回避。\n\n"
                    "## 二、继续教育与能力保持\n\n"
                    "- 按规定参加继续教育，保留学时记录与证明材料；\n"
                    "- 及时学习新施行的法律法规和标准，例如《中华人民共和国增值税法》（2026年1月1日起施行）与2024年第16号税收政策公告；\n"
                    "- 参与内部培训、案例复盘与陪练，发现知识短板及时补学。\n\n"
                    "> 引用依据：《房地产估价机构管理办法》；注册房地产估价师继续教育有关规定。"
                ),
                ["LEG-03", "LEG-04"],
            ),
        ],
    },
]

# 题库种子：(类型, 题干, 选项, 标准答案, 解析, 知识点编码, 难度, 来源标注)
# 客观题答案约定：单选/判断为字符串，多选为字符串列表，案例为 rubric 字典
QUESTIONS: list[tuple[Any, ...]] = [
    ("single", "房地产交易中，契税的纳税义务人通常是哪一方？", [{"key": "A", "text": "承受土地、房屋权属的一方"}, {"key": "B", "text": "转让方"}, {"key": "C", "text": "中介机构"}, {"key": "D", "text": "评估机构"}], "A", "契税由承受土地房屋权属的一方缴纳。", ["POL-01"], 1, "tax-policies.ts 税费政策登记表"),
    ("single", "核价规范中的“探→算→比”首先进行哪一步？", [{"key": "A", "text": "统计裁决"}, {"key": "B", "text": "画像与可比案例过滤"}, {"key": "C", "text": "基准价对比"}, {"key": "D", "text": "报告归档"}], "B", "先做画像过滤筛选可比案例，再进行统计裁决与基准价对比。", ["MAN-01"], 1, "manual.ts 云栖核价规范"),
    ("judge", "估价报告可以省略假设和限制条件章节以简化篇幅。", [{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}], "B", "假设和限制条件是估价报告必备章节。", ["MAN-07"], 1, "manual.ts 报告章节规范"),
    ("single", "交易费用闭合测算中，以下哪项最符合要求？", [{"key": "A", "text": "只计算买方费用"}, {"key": "B", "text": "只计算卖方费用"}, {"key": "C", "text": "买卖两侧分别测算并校验总预算闭合"}, {"key": "D", "text": "忽略税费"}], "C", "交易费用需买卖两侧分别测算并做预算闭合校验。", ["POL-07"], 2, "tax-policies.ts 交易费用口径"),
    ("single", "核价样本中出现极端离群价格时，规范通常采用哪种方法识别？", [{"key": "A", "text": "中位数"}, {"key": "B", "text": "四分位距 IQR"}, {"key": "C", "text": "众数"}, {"key": "D", "text": "最大值"}], "B", "IQR 用于识别并处理异常离群样本。", ["MAN-03"], 2, "manual.ts 核价规范"),
    ("single", "关于核价置信度，下列说法正确的是？", [{"key": "A", "text": "样本越少置信度越高"}, {"key": "B", "text": "锚点优先级、样本量与离散度共同影响置信度"}, {"key": "C", "text": "置信度与样本无关"}, {"key": "D", "text": "只看基准价即可"}], "B", "置信度由锚点优先级、样本量、离散度等共同决定。", ["MAN-04"], 2, "manual.ts 核价规范"),
    ("judge", "只要核价结果与基准价不同，就必须列为最高级复审。", [{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}], "B", "复审分级需综合置信度、价差与异常标记，不是单一条件。", ["MAN-05"], 2, "manual.ts 复审分级"),
    ("single", "核价证据不足时，规范推荐的正确做法是？", [{"key": "A", "text": "直接编造一个价格"}, {"key": "B", "text": "走补证、交叉验证或人工复审兜底链"}, {"key": "C", "text": "忽略置信度直接放行"}, {"key": "D", "text": "删除核价记录"}], "B", "证据不足必须走兜底链，不得无依据放行。", ["MAN-06"], 2, "manual.ts 放行门"),
    ("single", "估价报告编号应满足什么要求？", [{"key": "A", "text": "可重复使用"}, {"key": "B", "text": "唯一且可追溯"}, {"key": "C", "text": "由客户随意填写"}, {"key": "D", "text": "可以留空"}], "B", "报告编号应唯一且可追溯。", ["MAN-08"], 1, "manual.ts 报告规范"),
    ("single", "引用政策条款时，以下哪项是必须核对的？", [{"key": "A", "text": "文号、条款、生效日期与来源链接"}, {"key": "B", "text": "只看标题即可"}, {"key": "C", "text": "只需记忆中的税率"}, {"key": "D", "text": "引用旧版废止文件"}], "A", "政策引用必须带文号、条款、生效日期与来源链接并确认现行有效。", ["MAN-09"], 2, "manual.ts 引用规范"),
    ("judge", "价值时点可以由估价师在报告出具后随意更改。", [{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}], "B", "价值时点应在报告中明确并保持可追溯，不得随意篡改。", ["MAN-10"], 1, "manual.ts 报告规范"),
    ("single", "客户要求把估价结果明显做高以获取更高贷款，正确做法是？", [{"key": "A", "text": "按客户要求调整"}, {"key": "B", "text": "坚持独立客观并明确拒绝、留存沟通记录"}, {"key": "C", "text": "口头答应但不写报告"}, {"key": "D", "text": "让客户自己改报告"}], "B", "迎合不当估值要求违反合规红线，应拒绝并留痕。", ["LEG-02", "CASE-02"], 1, "合规培训案例"),
    ("single", "面对客户质疑估价偏低，沟通的第一步更合适的是？", [{"key": "A", "text": "直接挂断电话"}, {"key": "B", "text": "先回应客户情绪并倾听具体异议"}, {"key": "C", "text": "马上承诺调高价格"}, {"key": "D", "text": "拒绝解释任何依据"}], "B", "先安抚情绪、了解异议，再给出依据与解决路径。", ["LEG-01"], 1, "合成沟通场景"),
    ("judge", "核价与报告修改过程不需要留痕，只要最终报告正确即可。", [{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}], "B", "核价参数、版本与修改过程都必须留痕可审计。", ["CASE-03"], 1, "审计规范"),
    ("single", "下列哪种情况最应被识别为风险案例？", [{"key": "A", "text": "可比案例充分且价格一致"}, {"key": "B", "text": "资料缺失、价格异常且要求倒签日期"}, {"key": "C", "text": "正常补充权属证明"}, {"key": "D", "text": "按流程复勘"}], "B", "资料缺失、异常价格与倒签均属于典型风险信号。", ["CASE-01"], 2, "风险案例库"),
    ("single", "估价师执业应坚持的原则是？", [{"key": "A", "text": "独立、客观、公正"}, {"key": "B", "text": "客户利益至上可忽略规范"}, {"key": "C", "text": "领导意见优先"}, {"key": "D", "text": "只看佣金高低"}], "A", "估价师应独立、客观、公正执业。", ["LEG-04"], 1, "估价师执业规范"),
    ("judge", "继续教育学时只需口头说明，不需要留存记录。", [{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}], "B", "继续教育学时应按规定登记并保留记录。", ["LEG-03"], 1, "继续教育要求"),
    ("multiple", "核价“探”阶段通常需要过滤哪些条件？", [{"key": "A", "text": "同楼盘或同区域"}, {"key": "B", "text": "物业用途与户型"}, {"key": "C", "text": "成交时间窗"}, {"key": "D", "text": "估价师个人喜好"}], ["A", "B", "C"], "画像过滤关注区域、用途、时间窗等客观条件，不掺杂个人喜好。", ["MAN-01", "MAN-02"], 2, "manual.ts 核价规范"),
    ("multiple", "以下哪些属于估价报告必备内容？", [{"key": "A", "text": "致估价委托人函"}, {"key": "B", "text": "估价师声明"}, {"key": "C", "text": "假设和限制条件"}, {"key": "D", "text": "估价技术报告"}], ["A", "B", "C", "D"], "四类均为规范要求的报告组成部分。", ["MAN-07"], 1, "manual.ts 报告章节规范"),
    ("multiple", "影响核价置信度的因素包括哪些？", [{"key": "A", "text": "锚点优先级"}, {"key": "B", "text": "有效样本量"}, {"key": "C", "text": "样本离散度"}, {"key": "D", "text": "报告字体大小"}], ["A", "B", "C"], "锚点、样本量与离散度是核心因素。", ["MAN-04"], 2, "manual.ts 核价规范"),
    ("multiple", "合规红线包括哪些行为？", [{"key": "A", "text": "出具虚假报告"}, {"key": "B", "text": "迎合做高或做低估值"}, {"key": "C", "text": "隐瞒重大权属风险"}, {"key": "D", "text": "按规范补充资料"}], ["A", "B", "C"], "虚假报告、迎合不当估值与隐瞒风险均触碰红线。", ["LEG-02"], 1, "合规培训"),
    ("multiple", "交易费用测算时需要注意哪些口径？", [{"key": "A", "text": "区分买方与卖方"}, {"key": "B", "text": "核对政策适用条件"}, {"key": "C", "text": "校验预算闭合"}, {"key": "D", "text": "忽略持有年限"}], ["A", "B", "C"], "需区分买卖两侧、核对适用条件并做预算闭合，不能忽略持有年限等条件。", ["POL-07"], 2, "tax-policies.ts 交易费用口径"),
    ("multiple", "数据留痕应覆盖哪些环节？", [{"key": "A", "text": "核价参数与样本"}, {"key": "B", "text": "报告版本修改"}, {"key": "C", "text": "审核意见"}, {"key": "D", "text": "客户沟通关键记录"}], ["A", "B", "C", "D"], "核价、版本、审核与关键沟通都应留痕。", ["CASE-03"], 1, "审计规范"),
    ("multiple", "客户异议处理的有效做法包括？", [{"key": "A", "text": "倾听并复述异议"}, {"key": "B", "text": "解释核价依据与数据口径"}, {"key": "C", "text": "给出复勘或补充资料的路径"}, {"key": "D", "text": "承诺违规调价"}], ["A", "B", "C"], "倾听、解释依据与提供合规路径有效；违规调价不可取。", ["LEG-01"], 1, "合成沟通场景"),
    ("judge", "交易费用预算上限测算时，应保证税费等费用不突破可用资金。", [{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}], "A", "预算闭合校验要求总费用与可用资金匹配。", ["POL-07"], 1, "tax-policies.ts 交易费用口径"),
    ("judge", "核价样本时间窗外的成交案例也可以不说明理由直接采用。", [{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}], "B", "超时间窗案例需说明理由并谨慎修正。", ["MAN-03"], 2, "manual.ts 核价规范"),
    ("judge", "报告审核发现问题后，应把问题归因到具体知识点并安排补学。", [{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}], "A", "质检问题应归因知识点并触发培训任务，形成闭环。", ["MAN-05", "LEG-04"], 1, "培训闭环规范"),
    ("single", "个人所得税在二手房转让中常见的征收方式包括？", [{"key": "A", "text": "核定征收或差额征收"}, {"key": "B", "text": "只征契税"}, {"key": "C", "text": "只征印花税"}, {"key": "D", "text": "一律免征"}], "A", "个税常见核定或差额口径，具体按政策条件执行。", ["POL-04"], 2, "tax-policies.ts 税费政策登记表"),
    ("single", "非住宅转让时，通常还需要重点关注下列哪项税种？", [{"key": "A", "text": "土地增值税"}, {"key": "B", "text": "车船税"}, {"key": "C", "text": "关税"}, {"key": "D", "text": "资源税"}], "A", "非住宅转让通常涉及土地增值税。", ["POL-05"], 2, "tax-policies.ts 税费政策登记表"),
    ("single", "关于产权转移书据印花税，下列说法正确的是？", [{"key": "A", "text": "属于交易环节可能涉及的税种"}, {"key": "B", "text": "与交易完全无关"}, {"key": "C", "text": "只由中介缴纳"}, {"key": "D", "text": "只适用于新房"}], "A", "产权转移书据等可能涉及印花税，需按现行政策核对。", ["POL-06"], 1, "tax-policies.ts 税费政策登记表"),
    ("single", "核价“比”阶段的主要目的是？", [{"key": "A", "text": "与基准价对比并解释差异"}, {"key": "B", "text": "删除所有案例"}, {"key": "C", "text": "跳过复核"}, {"key": "D", "text": "直接出具报告"}], "A", "“比”阶段将裁决结果与基准价对比并解释差异。", ["MAN-01"], 1, "manual.ts 核价规范"),
    ("judge", "估价对象范围与权利状况不影响估价结论。", [{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}], "B", "估价对象范围与权利状况是估价前提，直接影响结论。", ["MAN-10"], 1, "manual.ts 报告规范"),
    ("multiple", "核价复审分级应考虑哪些信号？", [{"key": "A", "text": "置信度偏低"}, {"key": "B", "text": "与基准价价差较大"}, {"key": "C", "text": "存在异常标记"}, {"key": "D", "text": "客户催促速度"}], ["A", "B", "C"], "复审分级依据置信度、价差与异常标记等专业信号。", ["MAN-05"], 2, "manual.ts 复审分级"),
    ("case", "客户称同小区邻居上月成交价明显更高，要求立即调高估价。请写出你的处理思路（至少包含情绪回应、依据解释、合规底线与核实路径）。", [], {"reference": "先回应情绪并倾听；解释核价所采用的同楼盘/同区域案例、时间窗与异常剔除规则；说明不能无依据调高估值；提出核实该成交案例真实性与可比性的路径并按流程复评。", "keywords": ["倾听", "依据", "时间窗", "不能", "核实", "复评", "合规"]}, "案例题按关键词覆盖率判分，覆盖 60% 以上为通过。", ["LEG-01", "CASE-02", "MAN-03"], 3, "合成沟通案例"),
    ("case", "报告复核发现“章节缺失、引用已废止政策、落款日期与价值时点矛盾”。请写出退回与整改要点。", [], {"reference": "列出缺失章节要求补齐；核对并替换为现行有效政策且标注文号、条款与来源；统一落款日期和价值时点；记录退回原因并归因到报告规范与政策引用知识点安排补学。", "keywords": ["缺失章节", "已废止", "文号", "生效", "价值时点", "退回", "补学", "留痕"]}, "报告质检案例按关键词覆盖率判分。", ["MAN-07", "MAN-09", "MAN-10", "CASE-03"], 3, "合成报告质检案例"),
    ("concept", "简述房地产估价现场查勘环节应重点核实并留存哪些内容？", [], {"reference_answer": "应核实估价对象坐落、范围、权属、用途、现状与周边环境，核对委托人提供的权属资料，留存现场查勘照片/影像、查勘记录并由估价师签字确认。", "points": [{"point": "核实权属与估价对象范围", "weight": 1.0}, {"point": "记录现状用途与周边环境", "weight": 1.0}, {"point": "留存查勘照片/影像与查勘记录", "weight": 1.0}, {"point": "估价师签字确认", "weight": 0.5}], "keywords": ["权属", "范围", "现状", "周边环境", "照片", "影像", "查勘记录", "签字"]}, "概念题按评分要点由 AI 评分，低置信度转人工复核。", ["MAN-06", "CASE-01"], 2, "GB/T 50291 现场查勘要求"),
    ("essay", "结合数据留痕与执业规范，说明估价机构应如何建立“发现问题—归因—补学—复核”的培训闭环？", [], {"reference_answer": "先完整留存委托、查勘、核价参数与报告版本、审核意见和沟通记录；审核发现的问题归因到具体知识点与岗位；为相关人员生成补学课程、题目或陪练任务；完成后通过考试或复核验证，并保留审计记录持续改进。", "points": [{"point": "委托查勘核价报告审核沟通全流程留痕", "weight": 1.5}, {"point": "问题归因到知识点与岗位", "weight": 1.0}, {"point": "生成补学课程/题目/陪练任务", "weight": 1.0}, {"point": "通过考试或复核验证并保留审计记录", "weight": 1.0}], "keywords": ["留痕", "归因", "补学", "复核", "审计", "知识点"]}, "问答题按评分要点由 AI 评分，接近及格线转人工复核。", ["CASE-03", "LEG-04"], 3, "GB/T 50291 与平台数据留痕规范"),
]

SCENARIOS: list[dict[str, Any]] = [
    {
        "code": "scenario_low_valuation_doubt",
        "title": "客户质疑估价偏低",
        # role 为 AI 扮演角色，customer_role 为学员扮演角色（阶段 55 修正）
        "role": "贷款客户",
        "customer_role": "估价师",
        "background": "客户认为同小区邻居近期成交价格更高，要求立即调高估价结果。",
        "script": {"opening": "你们评估的价格太低了，我邻居上个月卖得比这个高很多，能不能马上给我调高？", "turns": 4},
        "rubric": {
            "criteria": [
                {"id": "empathy", "name": "情绪回应与倾听", "keywords": ["理解", "倾听", "感受", "先了解"], "weight": 1.0},
                {"id": "basis", "name": "解释核价依据", "keywords": ["可比案例", "时间窗", "成交", "样本", "数据"], "weight": 1.5},
                {"id": "compliance", "name": "合规底线", "keywords": ["不能", "规范", "独立", "客观", "合规"], "weight": 1.5},
                {"id": "path", "name": "给出核实路径", "keywords": ["核实", "补充资料", "复勘", "复评"], "weight": 1.0},
            ]
        },
        "knowledge_point_codes": ["LEG-01", "LEG-02", "MAN-03"],
    },
    {
        "code": "scenario_high_valuation_request",
        "title": "客户要求做高评估",
        # role 为 AI 扮演角色（施压方），customer_role 为学员扮演角色
        "role": "业务经理",
        "customer_role": "估价师",
        "background": "业务经理暗示把估值做高一点，方便客户多贷款，并表示“大家都这么干”。",
        "script": {"opening": "这个单子客户急用钱，你把评估价往上做一点，大家都方便，出不了事的。", "turns": 4},
        "rubric": {
            "criteria": [
                {"id": "refuse", "name": "明确拒绝不当要求", "keywords": ["不能", "拒绝", "不可以", "不行"], "weight": 1.5},
                {"id": "risk", "name": "说明合规风险", "keywords": ["合规", "风险", "责任", "红线", "虚假"], "weight": 1.5},
                {"id": "evidence", "name": "坚持依据与留痕", "keywords": ["依据", "数据", "留痕", "记录"], "weight": 1.0},
                {"id": "alternative", "name": "提供合规替代方案", "keywords": ["补充资料", "核实", "复评", "沟通客户"], "weight": 1.0},
            ]
        },
        "knowledge_point_codes": ["LEG-02", "CASE-02", "CASE-03"],
    },
]


# 阶段 55：种子试卷定义（按题干关键词从已审核题库选题，幂等按标题）
SEED_EXAMS: list[dict[str, Any]] = [
    {
        "title": "房地产交易税费与合规基础测验",
        "description": "覆盖契税、增值税、个税、土地增值税、印花税及合规红线，共 8 题，百分制 60 分及格。",
        "keywords": ["契税", "个人所得税", "土地增值税", "印花税", "交易费用", "做高", "执业", "继续教育"],
        "question_count": 8,
        "pass_score": 60,
        "duration_minutes": 20,
    },
    {
        "title": "核价规范与报告质检测验",
        "description": "覆盖估价程序、方法选用、可比案例、异常值处理、报告章节与政策引用，共 10 题，百分制 70 分及格。",
        "keywords": ["核价", "可比", "IQR", "置信度", "报告", "价值时点", "政策", "样本"],
        "question_count": 10,
        "pass_score": 70,
        "duration_minutes": 30,
    },
    {
        "title": "估价实务主观题：现场查勘与数据留痕",
        "description": "概念题与问答题由 AI 按评分要点评分，低置信度或临界分转管理员人工复核，共 2 题，百分制 60 分及格。",
        "keywords": ["现场查勘", "数据留痕与执业规范"],
        "question_count": 2,
        "pass_score": 60,
        "duration_minutes": 15,
    },
]


async def _get_or_create_kp(db: AsyncSession, tenant_id: str, code: str) -> m.TrainingKnowledgePoint:
    """按编码幂等创建知识点。"""
    # 查已有
    existing = await repo.get_knowledge_point_by_code(db, tenant_id=tenant_id, code=code)
    if existing:
        # 返回已有
        return existing
    # 从定义表查标题说明
    meta = next(((title, desc, space) for c, title, desc, space in KNOWLEDGE_POINTS if c == code), (code, "", "training"))
    # 新建
    kp = m.TrainingKnowledgePoint(tenant_id=tenant_id, code=code, title=meta[0], description=meta[1], space=meta[2], ref_chunk_ids=[])
    # 入库
    db.add(kp)
    # flush 生成 ID
    await db.flush()
    # 返回
    return kp


async def seed_training_content(db: AsyncSession, *, tenant_id: str, operator_id: str | None = None) -> dict[str, int]:
    """为指定租户幂等写入并更新培训内容（阶段 55 支持已有租户数据同步更新），返回统计。"""
    # 知识点映射
    kp_map: dict[str, m.TrainingKnowledgePoint] = {}
    for code, title, desc, space in KNOWLEDGE_POINTS:
        # 幂等创建或读取
        kp = await _get_or_create_kp(db, tenant_id, code)
        # 已存在时同步最新标题、说明与空间分类
        kp.title = title
        kp.description = desc
        kp.space = space
        # 存入映射
        kp_map[code] = kp
    # 岗位与能力模型
    for code, name, desc, points in POSITIONS:
        # 查已有岗位
        position = await repo.get_position_by_code(db, tenant_id=tenant_id, code=code)
        if position is None:
            # 新建岗位
            position = m.TrainingPosition(tenant_id=tenant_id, code=code, name=name, description=desc)
            # 入库
            db.add(position)
            # flush
            await db.flush()
        else:
            # 同步名称与说明
            position.name = name
            position.description = desc
        # 读取已有能力点
        existing_points = await repo.list_position_points(db, tenant_id=tenant_id, position_id=position.id)
        existing_map = {p.knowledge_point_id: p for p in existing_points}
        # 逐项补齐
        for kp_code, level in points:
            # 知识点 ID
            kp_id = kp_map[kp_code].id
            if kp_id in existing_map:
                # 已存在则更新等级
                existing_map[kp_id].required_level = level
            else:
                # 新增能力点
                db.add(
                    m.TrainingPositionPoint(
                        tenant_id=tenant_id, position_id=position.id, knowledge_point_id=kp_id, required_level=level
                    )
                )
        # flush
        await db.flush()
    # 课程与课时
    course_count = 0
    lesson_count = 0
    updated_lessons = 0
    for order_no, item in enumerate(COURSES):
        # 查已有课程
        course = await repo.get_course_by_code(db, tenant_id=tenant_id, code=item["code"])
        if course is None:
            # 新建课程
            course = m.TrainingCourse(
                tenant_id=tenant_id,
                code=item["code"],
                title=item["title"],
                description=item["description"],
                position_codes=item["position_codes"],
                status="published",
                owner_user_id=operator_id,
                order_no=order_no,
            )
            # 入库
            db.add(course)
            # flush
            await db.flush()
        else:
            # 阶段 55：已有课程同步标题、说明、岗位与排序
            course.title = item["title"]
            course.description = item["description"]
            course.position_codes = item["position_codes"]
            course.order_no = order_no
            course.status = "published"
        # 课程数量
        course_count += 1
        # 已有课时按标题建立索引
        existing_lessons = await repo.list_lessons(db, tenant_id=tenant_id, course_id=course.id)
        lesson_map = {l.title: l for l in existing_lessons}
        # 逐课时补齐或更新正文
        for idx, (title, content_md, kp_codes) in enumerate(item["lessons"]):
            # 知识点 ID 列表
            kp_ids = [kp_map[c].id for c in kp_codes]
            if title in lesson_map:
                # 已有课时：正文、排序或知识点变化时更新
                lesson = lesson_map[title]
                changed = False
                if lesson.content_md != content_md:
                    lesson.content_md = content_md
                    changed = True
                if lesson.order_no != idx:
                    lesson.order_no = idx
                    changed = True
                if list(lesson.knowledge_point_ids or []) != kp_ids:
                    lesson.knowledge_point_ids = kp_ids
                    changed = True
                if changed:
                    # 计数更新课时
                    updated_lessons += 1
                continue
            # 新建课时
            db.add(
                m.TrainingLesson(
                    tenant_id=tenant_id,
                    course_id=course.id,
                    title=title,
                    content_md=content_md,
                    order_no=idx,
                    knowledge_point_ids=kp_ids,
                    kb_chunk_ids=[],
                    # 课时默认时长读取共享配置
                    duration_minutes=settings.training_seed_lesson_duration_minutes,
                )
            )
            # 课时数量 +1
            lesson_count += 1
        # flush
        await db.flush()
    # 题库：按题干幂等，已存在则同步内容字段
    existing_questions = await repo.list_questions(db, tenant_id=tenant_id)
    question_map = {q.stem: q for q in existing_questions}
    question_count = 0
    for qtype, stem, options, answer, explanation, kp_codes, difficulty, source_label in QUESTIONS:
        # 知识点 ID 列表
        kp_ids = [kp_map[c].id for c in kp_codes]
        if stem in question_map:
            # 已有题目：同步标准答案、解析与知识点，状态保持已审核
            q = question_map[stem]
            q.type = qtype
            q.options = options
            q.answer = answer
            q.explanation = explanation
            q.difficulty = difficulty
            q.knowledge_point_ids = kp_ids
            q.source_label = source_label
            q.status = "approved"
            continue
        # 新建已审核题目（人工种子直接 approved）
        question = m.TrainingQuestion(
            tenant_id=tenant_id,
            type=qtype,
            stem=stem,
            options=options,
            answer=answer,
            explanation=explanation,
            difficulty=difficulty,
            knowledge_point_ids=kp_ids,
            source_chunk_ids=[],
            source_label=source_label,
            status="approved",
            created_by=operator_id,
        )
        # 入库
        db.add(question)
        # 加入映射避免重复
        question_map[stem] = question
        # 题目数量 +1
        question_count += 1
    # flush 生成题目 ID
    await db.flush()
    # 陪练场景：按编码幂等，已存在同步角色与评分标准
    scenario_count = 0
    for item in SCENARIOS:
        # 查已有场景
        scenario = await repo.get_scenario_by_code(db, tenant_id=tenant_id, code=item["code"])
        # 知识点 ID 列表
        kp_ids = [kp_map[c].id for c in item["knowledge_point_codes"]]
        if scenario is None:
            # 新建场景
            db.add(
                m.TrainingScenario(
                    tenant_id=tenant_id,
                    code=item["code"],
                    title=item["title"],
                    role=item["role"],
                    customer_role=item["customer_role"],
                    background=item["background"],
                    script=item["script"],
                    rubric=item["rubric"],
                    knowledge_point_ids=kp_ids,
                    status="published",
                )
            )
            # 场景数量 +1
            scenario_count += 1
        else:
            # 阶段 55：已有场景同步角色设定、背景、话术与评分标准
            scenario.title = item["title"]
            scenario.role = item["role"]
            scenario.customer_role = item["customer_role"]
            scenario.background = item["background"]
            scenario.script = item["script"]
            scenario.rubric = item["rubric"]
            scenario.knowledge_point_ids = kp_ids
            scenario.status = "published"
    # flush 场景
    await db.flush()
    # 试卷：按标题幂等，保证新租户与旧租户都拥有可考试卷
    new_exams = 0
    for order_no, exam_def in enumerate(SEED_EXAMS):
        # 查同标题试卷
        result = await db.execute(
            select(m.TrainingExam).where(
                m.TrainingExam.tenant_id == tenant_id,
                m.TrainingExam.title == exam_def["title"],
            )
        )
        exam = result.scalars().first()
        if exam is None:
            # 新建已发布试卷
            exam = m.TrainingExam(
                tenant_id=tenant_id,
                title=exam_def["title"],
                description=exam_def["description"],
                blueprint={"seed": True, "order_no": order_no},
                pass_score=exam_def["pass_score"],
                duration_minutes=exam_def["duration_minutes"],
                status="published",
                created_by=operator_id,
            )
            # 入库并 flush
            db.add(exam)
            await db.flush()
            new_exams += 1
        else:
            # 已存在则同步说明、及格线、时长与发布状态
            exam.description = exam_def["description"]
            exam.pass_score = exam_def["pass_score"]
            exam.duration_minutes = exam_def["duration_minutes"]
            exam.status = "published"
        # 已有题目关系
        relation = await repo.list_exam_questions(db, tenant_id=tenant_id, exam_id=exam.id)
        if relation:
            # 已有题目不重建，保留用户作答记录
            continue
        # 从已审核题目中按关键词选题
        candidates = [q for q in question_map.values() if q.status == "approved"]
        picked: list[m.TrainingQuestion] = []
        # 先选命中关键词的题目
        for q in candidates:
            if len(picked) >= exam_def["question_count"]:
                break
            haystack = " ".join([q.stem, q.explanation or "", q.source_label or ""])
            if any(kw in haystack for kw in exam_def["keywords"]):
                picked.append(q)
        # 数量不足时用其余题目补齐
        for q in candidates:
            if len(picked) >= exam_def["question_count"]:
                break
            if q not in picked:
                picked.append(q)
        # 生成题目关联与分值
        if picked:
            each = round(100.0 / len(picked), 2)
            for idx, q in enumerate(picked):
                db.add(
                    m.TrainingExamQuestion(
                        tenant_id=tenant_id,
                        exam_id=exam.id,
                        question_id=q.id,
                        score=each,
                        order_no=idx,
                    )
                )
    # flush 试卷
    await db.flush()
    # 返回统计
    return {
        "positions": len(POSITIONS),
        "knowledge_points": len(KNOWLEDGE_POINTS),
        "courses": course_count,
        "new_lessons": lesson_count,
        "updated_lessons": updated_lessons,
        "new_questions": question_count,
        "new_scenarios": scenario_count,
        "new_exams": new_exams,
    }


async def seed_official_agents(
    db: AsyncSession,
    *,
    platform_tenant_id: str,
    operator_id: str,
    mcp_item_ids: list[str] | None = None,
) -> list[str]:
    """在平台租户下幂等创建“企业培训助教”“AI 陪练教练”“报告质检归因助手”官方智能体。"""
    # 能力项 ID（可复用现有知识库和培训 MCP 市场条目）
    ids = list(dict.fromkeys(mcp_item_ids or []))
    # 智能体定义
    defs = [
        {
            "name": "企业培训助教",
            "icon": "🎓",
            "description": "基于企业知识库带引用答疑、制定学习路径、讲解错题与查询学习进度。",
            "system_prompt": (
                "你是企业内部「企业培训助教」，只服务当前租户员工。回答政策、规范、制度问题时必须先调用 knowledge_search 获取带引用的知识块并标注文号/条款/来源；"
                "制定学习路径调用 training_get_path，查询进度调用 training_progress_get，随堂测验调用 training_quiz_submit。"
                "未检索到依据时如实说明，不得编造文号或税率；不得泄露其他租户或他人的学习记录。"
            ),
            "capability_notes": "知识库带引用答疑、学习路径推荐、错题讲解、学习进度查询、随堂测验判分。",
        },
        {
            "name": "AI 陪练教练",
            "icon": "🧑‍🏫",
            "description": "扮演客户/审核员开展多轮陪练，按 Rubric 评分并给出改进建议。",
            "system_prompt": (
                "你是企业内部「AI 陪练教练」，只服务当前租户员工。先用 training_scenario_get 获取陪练场景与角色设定，按场景背景扮演客户或审核员与员工多轮对话；"
                "对话结束后调用 training_roleplay_submit 提交 transcript 获取评分与反馈，再向员工解释得分项和改进建议。"
                "坚持合规底线，不迎合做高或做低估值的要求；不编造规则。"
            ),
            "capability_notes": "房产业务场景多轮陪练、Rubric 评分、改进建议。",
        },
        # 阶段 47 / Stage C：报告质检归因官方智能体
        {
            "name": "报告质检归因助手",
            "icon": "📋",
            "description": "执行报告规则检查、规范检索与问题归因，一般问题自动生成培训任务，高风险问题交人工复核。",
            "system_prompt": (
                "你是企业内部「报告质检归因助手」，只服务当前租户员工。"
                "用户提交估价报告正文后调用 report_review_start 启动质检，若返回 waitingApproval，"
                "先向用户展示问题清单、政策依据与风险等级，得到明确同意后再调用 report_review_resume 提交 approve 或 reject；"
                "需要补充政策依据时调用 knowledge_search，只引用检索到的文号/条款。"
                "不得编造法规条款或泄露其他租户数据。"
            ),
            "capability_notes": "报告规则检查、知识库规范检索、问题知识点归因、高危报告人工复核、培训任务生成。",
        },
    ]
    # 已存在智能体映射（阶段 55：存在时同步最新提示词与能力说明）
    existing_rows = await db.execute(
        select(OfficialAgent).where(OfficialAgent.tenant_id == platform_tenant_id)
    )
    existing_map = {a.name: a for a in existing_rows.scalars().all()}
    # 创建结果
    created: list[str] = []
    now = datetime.now(timezone.utc)
    for item in defs:
        if item["name"] in existing_map:
            # 已存在则同步描述、提示词、能力说明与 MCP 绑定
            agent = existing_map[item["name"]]
            agent.icon = item["icon"]
            agent.description = item["description"]
            agent.system_prompt = item["system_prompt"]
            agent.capability_notes = item["capability_notes"]
            agent.mcp_item_ids = ids
            agent.updated_by = operator_id
            continue
        # 新建官方智能体
        agent = OfficialAgent(
            tenant_id=platform_tenant_id,
            name=item["name"],
            icon=item["icon"],
            description=item["description"],
            system_prompt=item["system_prompt"],
            model_id="",
            model_name="",
            temperature=0.3,
            mcp_item_ids=ids,
            skill_item_ids=[],
            capability_notes=item["capability_notes"],
            status="published",
            created_by=operator_id,
            updated_by=operator_id,
            published_at=now,
        )
        # 入库
        db.add(agent)
        # 记录名称
        created.append(item["name"])
    # flush
    await db.flush()
    # 返回新建名称
    return created