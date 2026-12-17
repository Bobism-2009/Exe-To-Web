// C++ startup: iostream and a vector, exceptions left on.
// clang++ -Os -o samples/cpphello.exe samples/cpphello.cpp
#include <iostream>
#include <vector>

int main() {
    std::vector<int> v;
    v.push_back(7);
    std::cout << "hello " << v[0] << "\n";
    return 0;
}
