import {
  ArcElement,
  BarController,
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  DoughnutController,
  Filler,
  Legend,
  LineController,
  LineElement,
  LinearScale,
  LogarithmicScale,
  PointElement,
  Tooltip,
} from 'chart.js'

let registered = false

// 按需注册 Insights 所需控制器、图形元素、坐标轴与插件；横轴采用 Category，不引入日期适配器。
export function ensureInsightsChartsRegistered(): void {
  if (registered) return
  registered = true
  ChartJS.register(
    BarController,
    LineController,
    DoughnutController,
    BarElement,
    LineElement,
    PointElement,
    ArcElement,
    CategoryScale,
    LinearScale,
    LogarithmicScale,
    Filler,
    Tooltip,
    Legend,
  )
}

ensureInsightsChartsRegistered()
