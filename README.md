# 生成草稿的分词编译与预算内段落切换

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

manifest 的字节偏移以 UTF-8 计算。ack 绑定草稿、词表和 endByte；used 表示已结 token 数。reserve 是输出所需 token 的最小剩余额度。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
