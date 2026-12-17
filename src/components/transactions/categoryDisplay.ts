import { getCategoryById } from "@/lib/categorization/categories";
import {
  ShoppingCart,
  Utensils,
  Car,
  Zap,
  Home,
  Heart,
  Film,
  ShoppingBag,
  TrendingUp,
  ArrowLeftRight,
  LineChart,
  Shield,
  GraduationCap,
  Plane,
  HelpCircle,
  Percent,
  Receipt,
  type LucideIcon,
} from "lucide-react";

export const iconMap: Record<string, LucideIcon> = {
  ShoppingCart,
  Utensils,
  Car,
  Zap,
  Home,
  Heart,
  Film,
  ShoppingBag,
  TrendingUp,
  ArrowLeftRight,
  LineChart,
  Shield,
  GraduationCap,
  Plane,
  HelpCircle,
  Percent,
  Receipt,
};

export function getCategoryIcon(categoryId: string): LucideIcon {
  const category = getCategoryById(categoryId);
  if (!category || !category.icon) return HelpCircle;
  return iconMap[category.icon] || HelpCircle;
}

export function getCategoryDisplay(categoryId: string): {
  name: string;
  icon: LucideIcon;
  color: string;
} {
  const category = getCategoryById(categoryId);
  const iconName = category?.icon || "";
  return {
    name: category?.name || "Unknown",
    icon: iconMap[iconName] || HelpCircle,
    color: category?.color || "#6b7280",
  };
}
