import CategorySections from "./CategorySections";

function Watering({ onCartUpdate, searchQuery = "" }) {
  return (
    <CategorySections
      selectedCategory="watering"
      onCartUpdate={onCartUpdate}
      searchQuery={searchQuery}
    />
  );
}

export default Watering;